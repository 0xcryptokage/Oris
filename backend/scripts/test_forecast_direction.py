"""Offline invariants for the CoinGecko direction experiment."""

import json
import subprocess
import unittest
from unittest.mock import patch

import numpy as np

import forecast_direction as d


def fixture():
    # One trade per second, with an extra minute after the forecast opens at t=0.
    seconds = np.arange(-1800, 60, dtype=float)
    closes = np.arange(-1800, 75, 15, dtype=float)
    hours = np.arange(-30, 2, dtype=float) * 3600
    prices = 42_000 + closes / 10
    return d.Signals(
        np.column_stack((hours, 40_000 + hours / 100)),
        np.column_stack((closes, prices)),
        np.column_stack((closes, prices - 10, np.full(len(closes), 20))),
        np.column_stack((closes, prices + 10, np.full(len(closes), 30))),
        np.column_stack((seconds, np.ones(len(seconds)), np.full(len(seconds), 3))),
    )


class ForecastTest(unittest.TestCase):
    def test_outcomes_use_minute_close_before_each_boundary(self):
        candles = d.series([[-60, 0, 0, 0, 10], [0, 0, 0, 0, 30], [240, 0, 0, 0, 20],
                            [300, 0, 0, 0, 5], [540, 0, 0, 0, 20]])
        labels = d.outcomes(candles, np.array([0, 300, 600]))
        np.testing.assert_equal(labels, [1, 0, np.nan])
        np.testing.assert_equal(d.eligible(labels, np.ones(3)), [True, False, False])
        self.assertFalse(d.eligible(np.array([1]), np.array([0]))[0])

    def test_unpublished_observations_never_change_inputs(self):
        for delay, flow in ((0, 5), (15, 30)):
            data = fixture()
            before, calls = d.features(data, np.array([0]), delay, flow)
            for candles in (data.orca, data.meteora, data.zerofi):
                candles[candles[:, 0] > -delay, 1] *= 2
            data.bitcoin[data.bitcoin[:, 0] > -3600, 1] *= 3
            data.swaps[data.swaps[:, 0] >= -flow, 1:] *= 4
            data.swaps = data.swaps[data.swaps[:, 0] < 0]
            after, updated = d.features(data, np.array([0]), delay, flow)
            np.testing.assert_equal(calls, updated)
            for key in before:
                np.testing.assert_equal(before[key], after[key], err_msg=key)

    def test_traded_size_and_direction_are_separate(self):
        data = fixture()
        # With five seconds of lag, the newest eligible bucket starts at -6.
        data.swaps[data.swaps[:, 0] == -5, 1] = 99_999
        features, _ = d.features(data, np.array([0]))
        self.assertEqual(features["orca_volume_15s"][0], 60)
        self.assertEqual(features["pressure_15s"][0], -0.5)
        self.assertEqual(features["meteora_volume_5m"][0], 20 * 20)
        self.assertEqual(features["agreement_60s"][0], 3)

    def test_stale_or_empty_pools_do_not_supply_opening_price(self):
        data = fixture()
        data.swaps = data.swaps[data.swaps[:, 0] < -300]
        data.meteora = data.meteora[data.meteora[:, 0] < -300]
        data.zerofi = data.zerofi[data.zerofi[:, 0] < -300]
        features, calls = d.features(data, np.array([0]))
        self.assertEqual(features["fresh_pools"][0], 0)
        self.assertTrue(np.isnan(calls[0]))

    def test_baseline_agrees_with_existing_chart_forecast(self):
        # Given identical input prices, the current replay must call the same side.
        script = """
          import {lockForecast} from "./forecast-model.mjs"
          const anchor = {time: 300000, price: 50123}
          const candles = [{endMs: 270000, close: 50000}, {endMs: 285000, close: 40000}]
          const swaps = [49500, 49995, 49996, 50000, 50001, 50500]
          const labels = swaps.map(price => {
            const path = lockForecast(anchor, {time: anchor.time, price}, {candles})
            return Math.sign(path.at(-1).price - anchor.price)
          })
          console.log(JSON.stringify({swaps, labels}))
        """
        result = json.loads(subprocess.check_output(
            ["node", "--input-type=module", "-e", script], cwd=d.BACKEND / "scripts"))
        gap = 10_000 * np.log(np.asarray(result["swaps"]) / 50_000)
        np.testing.assert_equal(d.current_direction(gap), result["labels"])

    def test_daily_resampling_pairs_the_same_rounds(self):
        days = np.repeat(np.arange(28), 288)
        self.assertEqual(d.day_interval(np.zeros(len(days)), days), [0, 0])
        self.assertEqual(d.day_interval(np.ones(len(days)), days), [1, 1])

    def test_frozen_predictions_do_not_change_when_test_results_are_reversed(self):
        times = np.arange(0, 28 * d.DAY, d.ROUND)
        signal = np.where(np.arange(len(times)) % 3 == 0, 1, -1)
        with patch.object(d, "features", return_value=({"signal": signal}, -signal)):
            boundary = times[-1] + d.ROUND
            model, majority, n = d.fit(None, times, signal, boundary)
            self.assertEqual(n, len(times) - 5)
            self.assertEqual(majority, -1)
            test = times + boundary
            good, first = d.compare(model, majority, None, test, signal, 0, 5)
            bad, second = d.compare(model, majority, None, test, -signal, 0, 5)
            self.assertEqual([row[2:] for row in first], [row[2:] for row in second])
            self.assertTrue(good["supportedGain"])
            self.assertFalse(bad["supportedGain"])


if __name__ == "__main__":
    unittest.main()
