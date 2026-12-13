import unittest

import numpy as np
import xgboost as xgb

import forecast_path as p


class PathTests(unittest.TestCase):
    def test_shape_and_size_decomposition_is_reversible(self):
        prices = np.exp(np.random.default_rng(76).normal(size=(8, 301)).cumsum(axis=1) / 10000)
        minute, detail = p.targets(prices[:, ::60], prices)
        self.assertEqual(minute.shape, (8, 5))
        self.assertEqual(detail.shape, (8, 295))
        reconstructed = p.assemble(minute, detail, np.sign(prices[:, -1] - prices[:, 0]))
        np.testing.assert_allclose(reconstructed, p.offsets(prices), atol=1e-11)

    def test_individual_second_can_change_without_changing_ending(self):
        fine = np.zeros((2, 295))
        fine[:, 60] = [7, -7]
        targets = np.array([[0., 1., -1., 0., 4.]] * 2)
        result = p.assemble(targets, fine, np.array([1, 1]))
        np.testing.assert_equal(np.flatnonzero(result[0] != result[1]), [61])
        np.testing.assert_equal(result[:, -1], [4, 4])

    def test_same_side_and_volatility_do_not_force_the_same_shape(self):
        features = np.repeat([[-1.], [1.]], 80, axis=0)
        labels = features * np.sin(np.arange(295) / 7)
        model = p.train_vector(features, labels, None, 5, 10)
        fine = model.predict(xgb.DMatrix(features[[0, -1]], nthread=1))
        result = p.assemble(np.ones((2, 5)), fine, np.ones(2))
        self.assertGreater(np.max(np.abs(result[0] - result[1])), 0.2)
        np.testing.assert_equal(result[:, -1], [1, 1])

    def test_win_rate_measures_moves_instead_of_side_of_opening(self):
        # Up twice followed by a dip and a flat print, still above opening.
        data = np.repeat([[1., 3., 2., 2.]], 2, axis=0)
        np.testing.assert_equal(p.moves(data, 1)[0], [1, 1, -1, 0])
        result = p.movement_score(np.array([0, 86400]), data, np.zeros_like(data), data, 1)
        self.assertEqual(result["moves"], 6)
        self.assertEqual(result["flatActual"], 2)
        self.assertEqual(result["candidate"]["rate"], 1.0)
        self.assertEqual(result["current"]["rate"], 0.0)

    def test_classifier_controls_only_terminal_direction(self):
        anchors = np.zeros((2, 5))
        fine = np.zeros((2, 295))
        paths = p.assemble(anchors, fine, np.array([1, -1]))
        self.assertEqual(paths.shape, (2, 300))
        np.testing.assert_equal(np.sign(paths[:, -1]), [1, -1])


if __name__ == "__main__":
    unittest.main()
