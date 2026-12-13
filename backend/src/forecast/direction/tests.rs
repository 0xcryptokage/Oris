use super::*;
use std::{collections::HashSet, fs};

#[test]
fn split_equality_and_missing_use_the_exported_branches() {
    let tree = Tree {
        feature: vec![0, 0, 0],
        values: vec![1.0, -1.0, 2.0],
        left: vec![1, -1, -1],
        right: vec![2, -1, -1],
        missing_left: vec![1, 0, 0],
    };
    assert_eq!(tree.predict(&[f64::NAN; 23]), -1.0);
    assert_eq!(tree.predict(&[1.0; 23]), 2.0);
    assert_eq!(MODEL.direction.trees.len(), 60);
    assert!(MODEL.magnitude.iter().all(|m| m.trees.len() == 60));
    assert_eq!(MODEL.trajectory.len(), 40);
    for tree in &MODEL.trajectory {
        for (i, &left) in tree.nodes.left.iter().enumerate() {
            if left < 0 {
                assert_eq!(tree.leaves[i].len(), 299);
            }
        }
    }
}

#[test]
fn filters_future_data_and_distinguishes_missing_from_zero_flow() {
    let t = 1_797_086_400;
    let mut frame = Frame {
        bitcoin: vec![(t - 7200, 10.0), (t - 3600, 11.0), (t, 5.0)],
        pools: [
            vec![
                Bar {
                    end: t - 30,
                    close: 100.0,
                    volume: 1.0,
                },
                Bar {
                    end: t - 15,
                    close: 100.0,
                    volume: 0.0,
                },
                Bar {
                    end: t + 15,
                    close: 500.0,
                    volume: 1.0,
                },
            ],
            vec![],
            vec![],
        ],
        flow: Some(vec![
            (t - 20, 3.0, 0.0),
            (t - 6, 0.0, 1.0),
            (t - 5, 0.0, 100.0),
        ]),
    };
    let ticks = [
        Some(Point {
            time: t * 1000 - 1,
            price: 102.0,
        }),
        Some(Point {
            time: t * 1000,
            price: 999.0,
        }),
        None,
    ];
    let x = frame.features(t, ticks).unwrap();
    assert_eq!(x[0], 10_000.0 * 1.02_f64.ln());
    assert_eq!(x[1], 1.0);
    assert_eq!(x[2], 10_000.0 * 1.1_f64.ln());
    assert_eq!(&x[15..17], &[4.0, 0.5]);
    frame.flow = Some(vec![]);
    assert_eq!(frame.features(t, ticks).unwrap()[15], 0.0);
    frame.flow = None;
    assert!(frame.features(t, ticks).unwrap()[15].is_nan());
    assert!(frame.features(t + 300, ticks).is_none());
}

// Rebuild real input frames independently of Python. The historical data lives
// in ignored storage and is optional for normal cargo test runs.
#[test]
#[ignore = "requires both CoinGecko archives and the gecko-path replay"]
fn matches_frozen_xgboost_replay() {
    const ROOT: &str = "data/forecast-backtest";
    let load = |name: &str| fs::read(format!("{ROOT}/2026-12-11/{name}.json")).unwrap();
    #[derive(Deserialize)]
    struct Flow {
        seconds: Vec<(u64, f64, f64)>,
    }
    let mut swaps = serde_json::from_slice::<Flow>(
        &fs::read(format!("{ROOT}/2026-11-13/orca-swaps.json")).unwrap(),
    )
    .unwrap()
    .seconds;
    let start = 1_794_528_000;
    swaps.retain(|s| s.0 >= start - 1200 && s.0 < start);
    swaps.extend(
        serde_json::from_slice::<Flow>(&load("orca-swaps"))
            .unwrap()
            .seconds
            .into_iter()
            .filter(|s| s.0 >= start),
    );
    let active = swaps
        .iter()
        .map(|s| (s.0 / 15 + 1) * 15)
        .collect::<HashSet<_>>();
    let orca: Vec<(u64, f64)> = serde_json::from_slice(&load("orca-cbbtc")).unwrap();
    let pools: [Vec<Bar>; 3] = [
        orca.into_iter()
            .map(|(end, close)| Bar {
                end,
                close,
                volume: if active.contains(&end) { 1.0 } else { 0.0 },
            })
            .collect(),
        serde_json::from_slice(&load("meteora-cbbtc")).unwrap(),
        serde_json::from_slice(&load("zerofi-cbbtc")).unwrap(),
    ];
    let bitcoin = serde_json::from_slice(&load("bitcoin-hourly")).unwrap();
    let mut frame = Frame {
        bitcoin,
        pools: Default::default(),
        flow: None,
    };
    let csv = fs::read_to_string(format!("{ROOT}/gecko-path/calls.csv")).unwrap();
    let expected = fs::read(format!("{ROOT}/gecko-path/paths.f64")).unwrap();
    let mut expected = expected.chunks_exact(8);
    let mut count = 0;
    for line in csv.lines().skip(1) {
        let mut fields = line.split(',');
        let t = fields.next().unwrap().parse::<u64>().unwrap();
        let up = fields.next().unwrap() == "1";
        frame.pools = pools.each_ref().map(|p| {
            // REST requests include empty intervals. The sparse archive drops
            // those, so retain the last known observation for an idle venue.
            // It expires for price purposes but establishes zero recent volume.
            let left = p.partition_point(|b| b.end < t - 1200).saturating_sub(1);
            p[left..p.partition_point(|b| b.end <= t)].to_vec()
        });
        frame.flow = Some(
            swaps[swaps.partition_point(|s| s.0 < t - 305)..swaps.partition_point(|s| s.0 < t)]
                .to_vec(),
        );
        let path = frame.path(t * 1000, [None; 3]).unwrap();
        assert_eq!(path[299] > 0.0, up, "prediction changed at {t}");
        for (i, p) in path.iter().enumerate() {
            let bps = f64::from_le_bytes(expected.next().unwrap().try_into().unwrap());
            assert!(
                (p * 1e4 - bps).abs() < 1e-5,
                "path changed at {t} second {}: {} vs {bps}",
                i + 1,
                p * 1e4
            );
        }
        count += 1;
    }
    assert_eq!(count, 8008);
    assert_eq!(expected.len(), 0);
}
