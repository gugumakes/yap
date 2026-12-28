# Ledger UI

Keep the paper, slip and ink theme tokens, compact controls, tabular figures and
keyboard order of the desktop app. Narrow windows keep the same actions behind
the filter drawer and use stacked details. The native receipt and the browser
printer have different presentation code.

## Motion inventory

| Surface and change                         | Existing behavior to preserve                                                                                                                           | With reduced motion                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Buttons, links, rows                       | Hover wash, pressed opacity and focus ring. Register rows transition between ink and selection colors.                                                  | State colors and focus remain visible.                            |
| Header, segmented controls and notices     | Selecting a page or changing a count updates its ink and background in place. Keep previously visited pages mounted.                                    | Same immediate update.                                            |
| Modal, picker and search                   | Native dialog fade. Select and combobox popup opacity transitions in 150 ms. Keep focus and dismissal on the native controls.                           | Native host applies the motion preference.                        |
| Dashboard, accounts and analytics          | Plot series appear in 340 ms with ease-out. Pointer highlights enter in 90 ms and leave in 120 ms. Keep exact totals and keyboard drill-down available. | Render the selected state directly.                               |
| Register                                   | Closed book spines lift 6 pt on hover over 150 ms. Paging, scroll restoration and revealing a selection are immediate to keep the cursor aligned.       | Retain selection without travel.                                  |
| Transaction editor                         | Receipt rises 78 pt over 180 ms. A saved slip feeds by its measured height over 280 ms with ease-out.                                                   | Keep the saved entry and the next draft visible without the feed. |
| Budgets, workspace diagnostics, FX and Git | Refresh rows and status in place. Show deferred loading indicators only while requests are current. Dialogs retain their submit and cancel guards.      | Same state and keyboard handling.                                 |

There are no custom drag-release gestures. Native scroll containers handle
momentum. Compare the light and dark views with the same ledger, cutoff, window
size and font settings.
