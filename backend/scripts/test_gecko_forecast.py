"""The CoinGecko-only model must be causal and preserve the separate closing call."""
import unittest
from unittest.mock import Mock

import numpy as np

import gecko_forecast as g


class GeckoForecastTest(unittest.TestCase):
    def test_prices_only_change_on_a_trade_and_eventually_expire(self):
        a = np.array([[0., 100.], [20., 101.], [160., 200.]])
        b = np.array([[0., 102.], [18., 104.]])
        c = np.array([[0., 900.], [21., 98.]])
        p, covered, moved = g.consolidate([a, b, c], 0, 300)
        self.assertEqual(p[0], 102)
        self.assertEqual(p[20], 104)
        self.assertEqual(p[21], 101)
        self.assertEqual(p[81], 101)
        self.assertTrue(np.isnan(p[82]))
        self.assertEqual(p[160], 200)
        np.testing.assert_equal(covered, [True, False])
        np.testing.assert_equal(np.flatnonzero(moved) + 1, [18, 20, 21, 160])
        # No usable opening can be recovered from a later update.
        p, _, _ = g.consolidate([a[1:], b[1:], c[1:]], 0, 300)
        self.assertTrue(np.isnan(p[:18]).all())

    def test_weak_shapes_are_damped_and_the_terminal_move_stays_exact(self):
        shape = np.sin(np.arange(1, 300) * np.pi / 150)
        models = [Mock(), Mock(), Mock()]
        models[0].predict.return_value = np.array([.7, .1, .5])
        models[1].predict.return_value = np.array([[8., 14.], [8., 14.], [0., 30.]])
        models[2].predict.return_value = np.stack((shape, shape * 0.001, np.zeros(299)))
        path, base = g.forecast(models, {"test": np.arange(3)}, np.ones(3, dtype=bool))
        np.testing.assert_allclose(path[:, -1], [8., -8., .01])
        self.assertEqual(path.shape, (3, 300))
        self.assertAlmostEqual(np.max(np.abs(path[0] - base[0])), 14.)
        self.assertLess(np.max(np.abs(path[1] - base[1])), 1.)
        np.testing.assert_equal(path[2], base[2])

    def test_no_future_prices_enter_fit_or_opening_prediction(self):
        t = np.arange(1100) * 300
        train = np.arange(len(t)) < 1050
        signal = np.cos(np.arange(len(t)))
        log_moves = 0.01 * signal[:, None] * np.sin(np.arange(301) / 77)
        h = g.History(t, {"x": signal}, 50000 * np.exp(log_moves), train.copy(), train.copy(), 0)
        h.usable[:] = True
        h.dense[:] = True
        a = g.forecast(g.fit(h, train), h.x, ~train)[0]
        h.prices[~train, 1:] *= 1.5
        b = g.forecast(g.fit(h, train), h.x, ~train)[0]
        np.testing.assert_array_equal(a, b)

    def test_only_moves_enter_direction_scores(self):
        real = np.array([[0., 1., 2., 1., 1.]])
        predicted = np.array([[1., 2., 2., 1., 3.]])
        result = g.movement(real, predicted, real, 1)
        self.assertEqual(result["unchanged"], 2)
        self.assertEqual(result["forecast"]["wins"], 2)
        self.assertEqual(result["forecast"]["losses"], 1)


if __name__ == "__main__":
    unittest.main()
