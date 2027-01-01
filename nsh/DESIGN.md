# Ledger UI

Keep the paper, slip and ink theme tokens, compact controls, tabular figures and
keyboard order of the desktop app. Narrow windows keep the same actions behind
the filter drawer and use stacked details. Keep receipt entry and keyboard focus
inside the native window.

## Navigation

The workspace NavStack holds up to 50 visits including the current one. A submitted
search or changed filter adds one visit. Typing only edits the input. Earlier visits
retain route parameters and scroll offsets. They share ledger data and never own
register rows or native handles. Back can pop multiple visits in one operation.
The budget detail stack keeps its register underneath for row focus.

The workspace owns one paper surface around the toolbar and page stack.
Keep native page backgrounds off in both stacks so the sheet remains visible
through budgets and its details. Only the book shelf sits directly on the desk.
The sidebar header displays the logo and workspace name. Settings below Git
contains workspace operations, language, appearance and keyboard help.
The bottom chevron and Mod+/ share one toggle.

## Motion inventory

| Surface and change                         | Existing behavior to preserve                                                                                                                            | With reduced motion                                               |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Buttons, links, rows                       | Hover wash, pressed opacity and focus ring. Register rows transition between ink and selection colors.                                                   | State colors and focus remain visible.                            |
| Sidebar, segmented controls and notices    | Hover and press change the ink or wash in place. Vertical tabs select immediately. Keep up to three distinct screens mounted.                            | Same immediate update.                                            |
| Sidebar disclosure                         | The shelf and adjacent page reflow together over 180 ms with ease-out. Labels and the disclosure arrow follow the selected state. Resizes are immediate. | Apply the new width immediately.                                  |
| Modal, picker and search                   | Native dialog fade. Select and combobox popup opacity transitions in 150 ms. Keep focus and dismissal on the native controls.                            | Native host applies the motion preference.                        |
| Dashboard, accounts and analytics          | Plot series appear in 340 ms with ease-out. Pointer highlights enter in 90 ms and leave in 120 ms. Keep exact totals and keyboard drill-down available.  | Render the selected state directly.                               |
| Register                                   | Closed book spines lift 6 pt on hover over 150 ms. Paging, scroll restoration and revealing a selection are immediate to keep the cursor aligned.        | Retain selection without travel.                                  |
| Transaction editor                         | Receipt rises 78 pt over 180 ms. A saved slip feeds by its measured height over 280 ms with ease-out.                                                    | Keep the saved entry and the next draft visible without the feed. |
| Budgets, workspace diagnostics, FX and Git | Refresh rows and status in place. Show deferred loading indicators only while requests are current. Dialogs retain their submit and cancel guards.       | Same state and keyboard handling.                                 |

There are no custom drag-release gestures. Native scroll containers handle
momentum. Compare the light and dark views with the same ledger, cutoff, window
size and font settings.
