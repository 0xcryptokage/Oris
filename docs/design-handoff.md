# Oris Contour design handoff

Archived first-round proposal. The owner reopened the identity decision on December 7, 2026. This handoff records Contour’s two-part ring and Manrope wordmark. [Current brand explorations](brand-round-2/identity-studies.png) · [Original Contour vector](https://www.figma.com/design/tVLw0vQ3K33O1QzsXq0gXy?node-id=1-2)

## Identity

| Element | Contour treatment |
| --- | --- |
| Primary lockup | Ink ring and Manrope Bold wordmark on paper or white. Preserve the two offset openings in the ring. |
| Inverse lockup | Paper ring and wordmark on ink. Use citron as a separate accent alongside the lockup. |
| Small mark | Ring alone for the favicon and reduced-width headers. Review the openings at 16, 24, and 32 px. |
| Primary palette | Ink `#222721`, citron `#E0F370`, paper `#F1F1E9`, and olive `#626958`. |
| Type | Manrope for headings, labels, and copy. IBM Plex Mono with tabular alignment for amounts, APRs, and timestamps in comparisons. |

Keep the visual emphasis on the pool, amount, period, and data basis. Use citron for the primary action, the active series in a dark chart, and a focus ring on dark surfaces. Use ink for dark charts and earnings cards. Label status changes in words and use amber or red for warnings or errors only when there is a status to communicate.

## Apply to the product screens

| Surface | Design direction |
| --- | --- |
| Explore and Search | Use a paper canvas, white tables with restrained borders, the compact Contour lockup, and a muted citron selection fill for the active tab and filters. Keep the chart series accessible by labeling the series and period. |
| Pool detail and comparison | Align monetary amounts and percentages in IBM Plex Mono. Place the citron primary action beside the calculation result. Keep missing or unsupported estimates clearly labeled as unavailable. |
| Profile | Use the same paper canvas, panel styles, and top navigation. Label saved data as device-local. |
| Share Studio and public result | Use the inverse logo and a paper headline amount on the ink 1200 × 630 card. Use citron for a small accent. Keep the pair, deposit, period, date, attribution, and estimate limits readable at social-feed scale. |

Use the 140 ms control transition for hover and tab selection and the 180 ms result transition after a fee estimate arrives. With reduced motion enabled, show the final state immediately. [UI review map](https://www.figma.com/design/tVLw0vQ3K33O1QzsXq0gXy?node-id=5-358) · [Existing share card](https://www.figma.com/design/tVLw0vQ3K33O1QzsXq0gXy?node-id=2-124)

The color roles, typography stacks, radii, and motion timings are available in [contour.css](../frontend/public/branding/contour.css). The UI and share-card treatments in this handoff are the next application of the selected identity. The Figma canvas and exported logo variants should be verified when editing access is available.
