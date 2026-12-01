"""POMCP baseline: open-loop Monte Carlo tree search with root sampling.

Follows POMCP (Silver & Veness, NeurIPS 2010), adapted to this game the same
way as open-loop MCTS:

* Belief.  The plane cannot see the fuel abundance p or the terrain beyond the
  window.  p gets a Beta posterior (one Bernoulli observation per revealed
  slot), and terrain beyond the window is filled in by a generative model.
* Root sampling.  Each simulation first draws p ~ posterior and a plausible
  continuation of the course, then flies it with the deterministic dynamics.
* Open-loop tree.  Tree nodes are action sequences (COAST / FLAP), not
  action-observation histories.  Each step reveals a new slot whose contents
  are continuous, so a history tree would branch on every simulation and never
  grow deeper than one level.  Because what the window reveals does not depend
  on the actions, the open-loop tree loses little, and the plane re-plans at
  every step anyway.
* UCB1 inside the tree.  A leaf is valued by the best of three hop-tracker
  rollouts (target offsets -6/0/+6, as in rollout_policy.py), so with a tree
  of depth 0 this reduces to the window-rollout baseline.
* Return = slots survived within the horizon, plus, if still flying at the
  horizon, ALIVE_VALUE + FUEL_VALUE per unit of fuel left.

Uses only `info` and `obs` (never the level files), standard library only.
Hyperparameters below must be tuned on validation courses, never on the test
levels.
"""
import math
import random
import time
import zlib

from flappy import COAST, FLAP

# ---- hyperparameters --------------------------------------------------------
# Tuned on validation courses 0-39 (grid over tree depth 1-20, horizon 40-150,
# fuel value 3-50, alive value 0-1000, simulations 100-2000) and confirmed on
# validation courses 40-119.  Shallow trees work best: with mean back-ups, a
# deep tree averages over many poor continuations and undervalues good actions.
N_SIMS = 300            # simulations per decision
MAX_DEPTH = 3           # depth of the search tree, in slots
HORIZON = 70            # slots simulated per simulation (tree + rollout)
UCB_C = 0.3             # exploration constant (returns are normalised to [0, 1])
FUEL_VALUE = 25.0       # value of one unit of fuel left at the horizon, in slots
ALIVE_VALUE = 200.0     # value of still flying at the horizon, in slots (stands in
                        # for the course beyond the horizon that a crash forfeits)
CENTER_WEIGHT = 0.0     # penalty per unit of |y - Y/2| at the horizon (as in rollout_policy.py)
PRIOR_A, PRIOR_B = 1.0, 1.0  # Beta prior on p
ROLLOUT_OFFSETS = (-6.0, 0.0, 6.0)  # leaf value = best hop-tracker rollout over these offsets
NEAR_PATH = 0.55        # share of sampled drops placed near the flight corridor
NEAR_SD = 10.0          # spread of those drops around the corridor
TIME_BUDGET_S = 100.0   # per level; per-decision safety cap = TIME_BUDGET_S / L
SEED = 238


class _Node:
    __slots__ = ("n", "w", "kids")

    def __init__(self):
        self.n = 0          # visits
        self.w = 0.0        # sum of normalised returns
        self.kids = [None, None]


class Policy:
    def __init__(self):
        self.rng = random.Random(SEED)
        self.capped_steps = 0   # decisions cut short by the time cap (diagnostic)

    def reset(self, info):
        self.u, self.g, self.Y = info["u"], info["g"], info["Y"]
        self.r, self.Fmax, self.D, self.L = info["r"], info["F_max"], info["D"], info["L"]
        self.hop = self.u ** 2 / (2 * self.g)
        key = info.get("level") or zlib.crc32(str(info.get("name", "")).encode())
        self.rng = random.Random(SEED * 1_000_003 + key)   # reproducible per course
        self.alpha, self.beta = PRIOR_A, PRIOR_B
        self.revealed = 0
        self.cap = TIME_BUDGET_S / max(1, self.L)

    # ---- belief over p --------------------------------------------------
    def _update_belief(self, window):
        for s in window:
            if s.x > self.revealed:
                self.revealed = s.x
                if s.fuel is None:
                    self.beta += 1
                else:
                    self.alpha += 1

    def _target(self, lo, hi, off=0.0):
        """Hop tracker's target altitude for a gap (lo, hi), shifted by off."""
        return max(lo + 2.0, min((lo + hi) / 2 - self.hop / 2 + off, hi - self.hop - 2.0))

    def _rollout(self, y, v, f, k, H, tgt, tgt_beyond, gaps, nvis, fuel, alive):
        """Fly the hop tracker from slot index k to the horizon; return its value."""
        u, g, Y, r, Fmax = self.u, self.g, self.Y, self.r, self.Fmax
        while k < H:
            gk = gaps[k] if k < nvis else None
            target = tgt[k] if k < nvis else tgt_beyond
            if f >= 1 and y + v - g < target and not (gk is not None and y + u >= gk[1] - 0.5):
                v = u
                f -= 1
            else:
                v -= g
            y += v
            if y <= 0.0 or y >= Y or (gk is not None and not (gk[0] < y < gk[1])):
                return k
            fk = fuel[k]
            if fk is not None and abs(y - fk) <= r:
                f = f + 1 if f < Fmax else Fmax
            k += 1
        return k + alive + FUEL_VALUE * f - CENTER_WEIGHT * abs(y - 0.5 * Y)

    # ---- decision -------------------------------------------------------
    def act(self, obs):
        self._update_belief(obs.window)
        if obs.fuel < 1 or not obs.window:
            return COAST

        t0 = time.perf_counter()
        rng = self.rng
        rnd, gauss, betav = rng.random, rng.gauss, rng.betavariate
        u, g, Y, r, Fmax = self.u, self.g, self.Y, self.r, self.Fmax
        alpha, beta = self.alpha, self.beta

        W = obs.window
        nvis = len(W)
        H = min(HORIZON, self.L - obs.x)          # slots until horizon or course end
        gaps = [s.gap for s in W]
        vis_fuel = [s.fuel for s in W]

        # rollout targets (one table per offset) on the visible part;
        # beyond the window, fly around the corridor of the last visible gap
        nxt_gap = [None] * nvis
        nxt = None
        for i in range(nvis - 1, -1, -1):
            if gaps[i] is not None:
                nxt = gaps[i]
            nxt_gap[i] = nxt
        last_gap = next((gp for gp in reversed(gaps) if gp is not None), None)
        anchor = (last_gap[0] + last_gap[1]) / 2 if last_gap else 0.5 * Y
        tables = []
        for off in ROLLOUT_OFFSETS:
            tgt = [self._target(*ng, off) if ng is not None else 0.45 * Y + off for ng in nxt_gap]
            beyond = min(max(anchor - self.hop / 2 + off, 10.0), Y - self.hop - 10.0)
            tables.append((tgt, beyond))
        n_extra = max(0, H - nvis)
        alive = ALIVE_VALUE if H < self.L - obs.x else 0.0   # nothing left past the finish
        norm = 1.0 / (H + alive + FUEL_VALUE * Fmax)

        root = _Node()
        for _ in range(N_SIMS):
            if time.perf_counter() - t0 > self.cap:
                self.capped_steps += 1
                break
            # 1. root sampling: p and a continuation of the course
            p = betav(alpha, beta)
            fuel = vis_fuel[:H]
            for _ in range(n_extra):
                if rnd() < p:
                    fy = anchor + gauss(0.0, NEAR_SD) if rnd() < NEAR_PATH else 6.0 + (Y - 12.0) * rnd()
                    fuel.append(4.0 if fy < 4.0 else (Y - 4.0 if fy > Y - 4.0 else fy))
                else:
                    fuel.append(None)

            # 2. tree phase: UCB1 over action sequences, one new node per simulation
            y, v, f = obs.y, obs.v, obs.fuel
            node, path, k, crashed = root, [], 0, False
            while node is not None and k < MAX_DEPTH and k < H:
                if f < 1:
                    a = COAST
                else:
                    a, best = None, -1.0
                    logn = math.log(node.n + 1)
                    for cand in (COAST, FLAP):
                        ch = node.kids[cand]
                        if ch is None or ch.n == 0:
                            a = cand
                            break
                        val = ch.w / ch.n + UCB_C * math.sqrt(logn / ch.n)
                        if val > best:
                            a, best = cand, val
                path.append((node, a))
                child = node.kids[a]
                if child is None:                        # expand, then evaluate the leaf
                    node.kids[a] = _Node()
                    node = None
                else:
                    node = child
                # dynamics, crash, pickup (same rules as flappy/env.py)
                if a == FLAP and f >= 1:
                    v = u
                    f -= 1
                else:
                    v -= g
                y += v
                gk = gaps[k] if k < nvis else None
                if y <= 0.0 or y >= Y or (gk is not None and not (gk[0] < y < gk[1])):
                    crashed = True
                    break
                fk = fuel[k]
                if fk is not None and abs(y - fk) <= r:
                    f = f + 1 if f < Fmax else Fmax
                k += 1

            # 3. leaf value: best of the hop-tracker rollouts (as in rollout_policy.py)
            if crashed:
                ret = k
            elif k >= H:
                ret = k + alive + FUEL_VALUE * f - CENTER_WEIGHT * abs(y - 0.5 * Y)
            else:
                ret = max(self._rollout(y, v, f, k, H, tgt, beyond, gaps, nvis, fuel, alive)
                          for tgt, beyond in tables)
            ret *= norm
            # 4. back up (each node's n counts its own visits; the root once per sim)
            root.n += 1
            for parent, a in path:
                ch = parent.kids[a]
                ch.n += 1
                ch.w += ret

        # act on the best mean value at the root
        best_a, best_q = COAST, -1.0
        for cand in (COAST, FLAP):
            ch = root.kids[cand]
            if ch is not None and ch.n > 0 and ch.w / ch.n > best_q:
                best_a, best_q = cand, ch.w / ch.n
        return best_a
