---
name: YAP · Yet Another Penny
colors:
  surface: '#f6f2e7'
  surface-dim: '#e2dcd0'
  surface-bright: '#fcfaf3'
  surface-container-lowest: '#fcfaf3'
  surface-container-low: '#f6f2e7'
  surface-container: '#ede8dc'
  surface-container-high: '#ebe4d5'
  surface-container-highest: '#e6e0d2'
  on-surface: '#1c1916'
  on-surface-variant: '#514a41'
  inverse-surface: '#1d1c1a'
  inverse-on-surface: '#efe9dc'
  outline: '#b8ae9b'
  outline-variant: '#d5cdbd'
  surface-tint: '#1d4e85'
  primary: '#1d4e85'
  on-primary: '#fcfaf3'
  primary-container: '#e6eff9'
  on-primary-container: '#1d4e85'
  inverse-primary: '#6aa8eb'
  secondary: '#186246'
  on-secondary: '#fcfaf3'
  secondary-container: '#e6f2ec'
  on-secondary-container: '#186246'
  tertiary: '#9e5614'
  on-tertiary: '#fcfaf3'
  tertiary-container: '#f9efe0'
  on-tertiary-container: '#9e5614'
  error: '#b63024'
  on-error: '#fcfaf3'
  error-container: '#fae8e5'
  on-error-container: '#b63024'
  background: '#e2dcd0'
  on-background: '#1c1916'
  surface-variant: '#ede8dc'
typography:
  hero:
    fontFamily: Special Elite
    fontSize: 34px
    fontWeight: '400'
    lineHeight: 36px
    letterSpacing: 0.01em
  total:
    fontFamily: Special Elite
    fontSize: 26px
    fontWeight: '400'
    lineHeight: 28px
    letterSpacing: '0'
  title:
    fontFamily: Special Elite
    fontSize: 22px
    fontWeight: '400'
    lineHeight: 25px
    letterSpacing: 0.01em
  amount:
    fontFamily: Special Elite
    fontSize: 19px
    fontWeight: '400'
    lineHeight: 22px
    letterSpacing: '0'
  section:
    fontFamily: Special Elite
    fontSize: 17px
    fontWeight: '400'
    lineHeight: 23px
    letterSpacing: '0'
  lead:
    fontFamily: Special Elite
    fontSize: 16px
    fontWeight: '400'
    lineHeight: 22px
    letterSpacing: '0'
  body:
    fontFamily: Courier Prime
    fontSize: 15px
    fontWeight: '400'
    lineHeight: 22px
    letterSpacing: '0'
  compact:
    fontFamily: Courier Prime
    fontSize: 14px
    fontWeight: '400'
    lineHeight: 20px
    letterSpacing: '0'
  note:
    fontFamily: Courier Prime
    fontSize: 13px
    fontWeight: '400'
    lineHeight: 19px
    letterSpacing: '0'
  caption:
    fontFamily: Courier Prime
    fontSize: 12px
    fontWeight: '700'
    lineHeight: 16px
    letterSpacing: 0.06em
  stamp:
    fontFamily: Courier Prime
    fontSize: 11px
    fontWeight: '700'
    lineHeight: 14px
    letterSpacing: 0.08em
rounded:
  xs: 1px
  sm: 1.5px
  DEFAULT: 2px
  md: 3px
  bezel: 8px
spacing:
  unit: 4px
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  ruledLine: 24px
  gutter: 12px
  margin-desktop: 16px
---

# Design System: YAP (Yet Another Penny)

## 1. Visual Theme & Atmosphere

YAP is a tactile, analog bookkeeping workbench crafted for local-first, double-entry personal and family accounting. Rather than imitating translucent modern SaaS dashboards, its interface feels like a quiet, sun-warmed accountant's desk: warm raw-linen book spines stand upright on a matte parchment desk surface, opening into cotton-paper ledger spreads marked with 24px horizontal ruling, a vermilion margin line, and crisp double-rule accounting totals. Every transaction lives on a bright cream receipt slip clipped or pasted directly into its chronological day folio, while new entries extrude upward from a stationary matte-black **NO.80 PRESS** thermal ticket printer docked at the bottom of the screen.

The visual philosophy balances high information density with unmistakable material hierarchy and editorial calm. Surfaces are strictly warm-neutral and opaque—never frosted, glossy, or violet-tinted—relying on subtle tonal stepping (desk → cotton paper → cream slip), hairline dashed dividers, ink-bleed typewriter headings, and SVG pen-plotter hatching patterns to separate layers. Both Light ("Daylight Ledger") and Dark ("Lamp-Lit Study") themes are engineered to strict automated accessibility contracts: primary ink maintains at least a 7:1 WCAG AAA contrast ratio on paper and slips, secondary and muted inks maintain at least 4.5:1 WCAG AA, all fonts are self-hosted offline with zero external requests, and motion degrades cleanly under `prefers-reduced-motion`.

## 2. Color Palette & Roles

Colors are organized by physical material and accounting function. Every core token maps cleanly between the default **Light** theme (`:root`) and **Dark** theme (`:root[data-theme='dark']`).

### Primary Foundation

| Descriptive Name | Light Hex | Dark Hex | CSS Token | Role |
| :--- | :--- | :--- | :--- | :--- |
| **Warm Parchment Desk** | `#e2dcd0` | `#11100f` | `--bg-desk` / `--bg-canvas` | Outer workbench canvas and backdrop behind open ledger sheets |
| **Cotton Ledger Paper** | `#f6f2e7` | `#181715` | `--bg-paper` / `--bg-surface` | Primary report sheets, day folio columns, filter bar, and active folder tab surfaces |
| **Cream Carbon Slip** | `#fcfaf3` | `#211f1c` | `--bg-slip` | Elevated transaction slips, budget envelope cards, form inputs, modals, and popovers |
| **Sandstone Wash** | `#ede8dc` | `#1e1c19` | `--bg-surface-subtle` | Navigation sidebar, inactive badges, `.kbd` keycaps, skeleton shimmers, archived envelopes, and subtle chip fills |
| **Pressed Linen Hover** | `#e6e0d2` | `#272420` | `--bg-surface-hover` | Hover feedback on buttons, menu items, and interactive rows |
| **Raw Linen Bookcloth** | `#ebe4d5` | `#24211e` | `--book-cloth` | Closed monthly ledger spines and opened book endcaps (`#f1ebdd` / `#2c2824` on hover) |
| **Bound Cover Charcoal** | `#282522` | `#efe9dc` | `--book-open-cover` | Opened monthly ledger sticky spine cover (paired with `--book-open-ink`: `#fcfaf3` / `#181715`) |
| **Press Matte Bezel** | `#1d1c1a` | `#0b0a09` | `--bg-bezel` | Stationary NO.80 PRESS thermal printer housing (edged with `--border-bezel`: `#35322e` / `#2c2925`) |
| **Hairline Parchment Rule** | `#d5cdbd` | `#302c27` | `--border-default` | Default 1px borders, dashed dividers, and 3px accounting double rules |
| **Pressed Spine Border** | `#b8ae9b` | `#474139` | `--border-strong` | Emphasized container edges, modal frames, book spines, and hovered controls |
| **Ledger Ruled Line & Margin** | `rgba(38, 32, 24, 0.08)` / `rgba(182, 48, 36, 0.25)` | `rgba(238, 232, 220, 0.06)` / `rgba(232, 104, 92, 0.26)` | `--paper-ruled` / `--paper-margin` | 24px horizontal paper ruling and the 14px left vermilion spine rule |

### Accent & Interactive

| Descriptive Name | Light Hex | Dark Hex | CSS Token | Role |
| :--- | :--- | :--- | :--- | :--- |
| **Carbon Ledger Blue** | `#1d4e85` | `#6aa8eb` | `--accent-primary` / `--semantic-exchange` | Keyboard focus rings, active selection outlines, asset indicators, FX exchange stamps, and interactive drill-down links |
| **Carbon Copy Wash** | `#e6eff9` | `rgba(106, 168, 235, 0.14)` (`#192432` selected) | `--accent-soft` / `--bg-surface-selected` | Selected register slips, draft paste slots, filtered-scope badges, and auto-trading leg boxes |
| **Brushed Paperclip Steel** | `#7b7367` / `#c8c1b4` | `#9e9688` / `#d6cfc2` | `--paperclip-wire` / `--paperclip-hi` | Metallic wire and rim highlight on clipped memo notes |

### Typography & Text Hierarchy

| Descriptive Name | Light Hex | Dark Hex | CSS Token | Role & Contrast Contract |
| :--- | :--- | :--- | :--- | :--- |
| **Typewriter Charcoal Ink** | `#1c1916` | `#efe9dc` | `--text-primary` | Primary body copy, memos, amounts, solid primary CTA fills, and top 2px ink borders (≥ 7:1 AAA on paper & slips) |
| **Sepia Carbon Ink** | `#514a41` | `#b8b0a1` | `--text-secondary` | Secondary labels, inactive tabs, fractional decimals, and keycap glyphs (≥ 4.5:1 AA) |
| **Weathered Pencil Gray** | `#665e52` | `#948b7e` | `--text-muted` | Metadata timestamps, currency codes, section kickers, placeholders, and Equity account dots (≥ 4.5:1 AA) |

### Functional States & Domain Coding

| Descriptive Name | Light Hex (Ink / Soft) | Dark Hex (Ink / Soft) | CSS Token | Accounting & UI Role |
| :--- | :--- | :--- | :--- | :--- |
| **Ledger Emerald** | `#186246` / `#e6f2ec` | `#4ec493` / `rgba(78, 196, 147, 0.13)` | `--semantic-positive` / `-soft` | Income accounts, positive net savings, cleared status stamps, balanced checksums, passed EOD assertions, printer ready LED |
| **Vermilion Audit Red** | `#b63024` / `#fae8e5` | `#eb6d60` / `rgba(235, 109, 96, 0.14)` | `--semantic-negative` / `-soft` | Liabilities, negative net savings, failed EOD assertions, validation errors, unpriced FX warnings, destructive discard actions |
| **Ochre Amber Stamp** | `#9e5614` / `#f9efe0` | `#e2a050` / `rgba(226, 160, 80, 0.13)` | `--semantic-warning` / `-soft` | Expenses accounts, pending transaction stamps, unbalanced delta warnings, recurring reminders, stale FX notices |
| **Carbon Exchange Blue** | `#1d4e85` / `#e6eff9` | `#6aa8eb` / `rgba(106, 168, 235, 0.13)` | `--semantic-exchange` / `-soft` | Multi-currency FX exchanges, auto-generated `Equity:Trading:*` legs, raw double-entry sign mode |
| **Terracotta & Slate Meter** | `#b4552b` spent / `#31659a` assigned / `#d9d3c5` track | `#d67745` spent / `#5c97d0` assigned / `#49453f` track | `--bar-spent`, `--bar-assigned`, `--bar-open` | Budget envelope progress tracks (paired with `--bar-marker`: `#655c50` / `#ded5c2` and `--spent-ink`: `#9c421d` / `#ffa375`) |

> **Forbidden Palette Rule:** Purple and violet utility scales (`purple-*`, `violet-*`) are explicitly disallowed by automated design tests to preserve the warm archival palette.

## 3. Typography Rules

### Font Families & Character

All primary faces are bundled locally as WOFF2 files in `public/fonts/` with `font-display: swap` and zero external font requests:

1. **Display Face — `Special Elite` (`--font-display`, `.ink-display`)**
   - *Character:* Distressed mechanical typewriter serif evoking inked ribbon impressions on cotton stock. Enhanced with a subtle `--ink-bleed` text-shadow (`0 0 0.55px rgba(28, 25, 22, 0.34)` in light mode; `0 0 0.45px rgba(239, 233, 220, 0.16)` in dark mode).
   - *CJK Pairing:* Falls back seamlessly to classical Chinese editorial serif (`'STFangsong', 'FangSong', 'FangSong_GB2312', 'Noto Serif SC', 'Songti SC', serif`) so bilingual titles preserve the ink-on-paper cadence.
   - *Usage:* Hero net worth totals, page headings, day folio dates, transaction memos, account root headers, and bound book month numerals.

2. **Body & Tabular Mono Face — `Courier Prime` 400 & 700 (`--font-mono`, `.num`)**
   - *Character:* Crisp, generous-x-height slab monospace designed for sustained reading of dense ledgers, account trees, form controls, and aligned currency tables. Shares the same FangSong/Songti CJK serif fallback.
   - *Usage:* Default `body` font across the entire workbench. Applied with `font-variant-numeric: tabular-nums; letter-spacing: 0;` via `.num` for all monetary figures, dates, ratios, and chart axes.

3. **System Sans Fallback — `-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Noto Sans SC', sans-serif` (`--font-sans`)**
   - Defined as a utility token for rare system-native fallback contexts; the active UI almost exclusively pairs `Special Elite` and `Courier Prime`.

### Hierarchy & Weights

YAP defines a bespoke 11-step pixel type scale in `@theme` so font legibility stays crisp even while `html { font-size: 12.5px; }` compacts `rem`-based spacing:

| Token | Size | Family | Weight | Tracking / Line-Height | Typical Usage |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `--text-hero` | `34px` | Special Elite | 400 | `+0.01em` / `1.05` | Dashboard Net Worth / Filtered Impact primary figure |
| `--text-total` | `26px` | Special Elite | 400 | `0` / `1.08` | Monthly ledger spine month number (`01`–`12`), major summary totals |
| `--text-title` | `22px` | Special Elite | 400 | `+0.01em` / `1.15` | Page titles (`Analytics & Plotter Reports`), Day Folio date headers, hero decimal suffix |
| `--text-amount` | `19px` | Special Elite / Courier Prime | 400 / 700 | `0` to `-0.04em` / `1.2` | Account root titles, upcoming expenses total, budget envelope available balance |
| `--text-section` | `17px` | Special Elite | 400 | `0` / `1.35` | Modal titles, cashflow summary values, transaction memo input |
| `--text-lead` | `16px` | Special Elite | 400 | `0` / `1.35` | Transaction slip memo headings (`line-clamp-2`), owner tab emoji |
| `--text-body` | `15px` | Courier Prime | 400 / 700 | `0` / `1.45` | Default document body, workspace name, combobox inputs, menu rows |
| `--text-compact` | `14px` | Courier Prime | 400 / 700 | `0` / `1.4` | Sidebar navigation and actions, filter search input, upcoming expense rows |
| `--text-note` | `13px` | Courier Prime | 400 / 700 | `0` / `1.45` | Date inputs, filter dropdowns, balance assertions, toolbar toggles, printer keys |
| `--text-caption` | `12px` | Courier Prime | 700 | `+0.06em`–`+0.14em` / `1.3` | Uppercase section kickers, status stamps, chart axes, `.kbd` keycaps, folio numbers |
| `--text-stamp` | `11px` | Courier Prime | 700 | `+0.08em` / `1.0` | Micro valuation warnings, book spine year labels, currency prefixes on envelopes |

### Spacing Principles

- **Type-Scale Independence:** `html` sets `font-size: 12.5px` to keep Tailwind's `rem` spacing compact across dense financial screens, while explicit `px` text tokens prevent copy from shrinking below comfortable reading sizes.
- **Uppercase Rubber Stamps:** Metadata kickers, status tags, and printer labels pair `11px–12px` bold `Courier Prime` with wide tracking (`0.06em` to `0.14em`) and uppercase casing to mimic inked rubber stamps.
- **Tabular Precision:** All currency figures use `.num` (`tabular-nums`) with right-aligned columns and dotted leader lines (`.slip-dots`) so decimal points align cleanly across multi-line slips and reports.

## 4. Component Stylings

### Buttons

Corners are intentionally architectural and razor-crisp (`1.5px` to `3px` radius; `rounded-lg` is banned by automated tests). Transitions animate only color, border, opacity, shadow, or GPU `transform`—never `transition-all` or layout properties (`width`, `height`, `padding`, `margin`).

- **Primary Ink CTA:** Solid charcoal ink fill (`bg-ink text-slip border border-ink font-bold`), `h-7` (`28px`) in toolbars or `px-3 py-2` in dialogs, `rounded-[3px]`, `hover:opacity-90`, `disabled:opacity-40`. On the dark NO.80 PRESS bezel, the primary action inverts to cream paper (`bg-slip text-ink border-slip hover:bg-paper`) paired with a scissors icon ("tear off & save").
- **Secondary Slip Button:** Cream surface (`bg-slip border border-border text-ink-secondary`), `rounded-[1.5px]` or `rounded-[3px]`, transitions to `border-border-strong bg-surface-hover text-ink` on hover.
- **Segmented Ink Toggles:** Contained in `rounded-[1.5px] border border-border bg-slip` with internal `1px` vertical dividers; active segment flips to solid `bg-ink font-bold text-slip` (e.g., `Books | Days`, `6M | 1Y | ALL`, `Standard | Exchange`, `Monthly Cashflow | Net Worth`).
- **Dashed Utility / Reset Buttons:** `border border-dashed border-ink/55 bg-surface-subtle` with uppercase `12px` bold ink text for "Clear" filter actions or "+ Schedule expense" prompts.
- **Mechanical Press Keys (Bezel):** Dark anodized keycaps (`bg-[#292724]` cancel / `bg-[#312e29]` save-and-new) with warm metallic borders (`#35322e` / `#595249`) and `#cfc7b8`–`#f4efe4` silkscreen text.
- **Icon-Only Buttons & Accessibility:** Every icon-only button carries a mandatory `aria-label` (enforced by `src/design.test.ts`). All icons use a unified 24×24 viewBox stroke icon set (`stroke-width: 1.8`, round caps and joins, sized `9px–18px`).

### Cards & Ledger Containers

Elevation is quiet and paper-thin: soft warm ambient shadows (`0 1px 2px rgba(28, 25, 22, 0.06)` to `0 1px 3px rgba(28, 25, 22, 0.08)`), never heavy drop shadows or glassmorphism (`backdrop-filter` / `backdrop-blur` are strictly prohibited).

- **Cotton Ledger Report Sheet:** `rounded-[3px] border border-border bg-paper` enhanced with `.ledger-spine` (18px left padding, 14px subtle spine shading, and 1px vermilion margin line) and `.accounting-double-rule` (`3px double var(--border-default)`) separating major financial sections.
- **Transaction Receipt Slip:** `rounded-[2px] border border-border border-t-2 border-t-ink bg-slip px-2.5 py-2` with a distinctive `2px` dark ink top bar. Hovering strengthens the border; selecting applies `.register-selected` (`bg-surface-selected`, `border-accent`, `1px` accent ring). Headerless slips reveal an inline corner-docked action strip on hover.
- **Pinned Memo Slip (`.memo-slip-card`):** Ruled cream card (`rounded-[2px] border border-border bg-slip` with 24px ruled lines) topped with an SVG brushed-metal `.memo-paperclip` overhanging the top-right edge (`top: -10px; right: 14px`) with a crisp drop shadow.
- **Modals (`ModalShell`):** Centered over a flat `bg-black/40` scrim (no blur) with `rounded-[3px] border border-border-strong border-t-2 border-t-ink bg-slip shadow-xl` and `max-h-[90vh]`. Popover menus mirror this exact `border-t-2 border-t-ink bg-slip` recipe.
- **Toasts:** Anchored bottom-right (`right-4 bottom-4 z-50`), `rounded-[3px] border border-t-2 px-3 py-2 shadow-lg`, color-coded via semantic soft fills (`positive-soft`, `warning-soft`, `negative-soft`, or `slip` with `border-t-ink`).

### Navigation

- **Left sidebar:** A `196px` sandstone column shows the logo and workspace name above the New Transaction, New Balance Assertion and Command buttons, then the five main pages. The selected page has a cream slip background and a `3px` ink rule on its left. Local report and budget tabs retain the horizontal folder styling.
- **Collapsed sidebar:** Click the icon-only chevron or press `⌘ /` (Windows and Linux `Ctrl+/`) to switch between the full sidebar and a `60px` icon column. Keep the icons and their order stable. Tooltips show names and shortcuts. Remember the desktop choice across launches. A narrow window below `600px` opens labels over the page without changing the desktop preference.
- **Status and editing:** Keep Git and Settings above the chevron, in that order. Settings contains workspace operations, language, appearance and keyboard help. The logo and workspace name are static. Undo and Redo follow the global filters when available and move to the sidebar when the filters are hidden.

### Inputs & Forms

- **Standard Field Geometry:** Compact `h-[26px]` in filter bars (`rounded-[1.5px] border border-border bg-slip text-compact`), transitioning to `border-accent` on focus with a crisp `1.5px solid var(--accent-primary)` `focus-visible` outline (`outline-offset: 1px`).
- **Global Filter Bar (`FilterBar`):** Persistent `bg-paper border-b border-border` strip at the top of the page (hidden on Budgets) containing submitted search, `YYYY-MM-DD → YYYY-MM-DD` split date range, and 6 fuzzy comboboxes (`Account`, `Project`, `Tag` + scope, `Payee`, `Status`, `Kind`), plus removable dashed filter chips.
- **Fuzzy Combobox & Floating Listbox:** Typeahead inputs backed by `@floating-ui/dom` portaled dropdowns (`FloatingListbox`) with keyboard arrow/enter navigation, usage-weighted ranking, and instant blur dismissal.
- **Receipt Memo & Posting Editors:** Inside the thermal ticket, the memo field renders borderless (`border-transparent bg-transparent`) in `17px` `Special Elite` until hovered or focused (`focus:border-accent focus:bg-paper/45`), while posting rows stack with dashed `border-border/85` dividers and an inline dashed `+ Add Row` strip.

### Domain-Specific Components

1. **NO.80 PRESS Thermal POS Printer Dock (`TransactionFormModal` + `App.svelte`)**
   - A signature hardware metaphor anchored bottom-center (`396px` wide, expanding to `424px` at `≥ 1200px`).
   - Composed of three physical strata: an upward-facing `.serrated-edge-top` zig-zag tear edge, a scrollable cream thermal receipt (`max-h-[calc(100vh-192px)]`) ending in a double-ruled checksum bar and generative SVG barcode, and a matte charcoal metal housing (`rounded-t-[8px] bg-bezel`) with a recessed black feed slot (`6px`), glowing emerald LED (`#4ec493` with flash animation on save), `NO.80 PRESS · DOUBLE-ENTRY TICKET` silkscreen typography, and tactile submit keys.
   - Submitting plays a hardware choreography: the torn receipt detaches and flies via WAAPI (`flyTornSlip`, 330ms cubic-bezier) directly onto the target Day Column or Monthly Book Spine, triggering `.animate-slip-land` or `.animate-spine-pulse` + a `+1` stamp pop.

2. **Linen-Bound Monthly Ledger Books & Day Folios (`VirtualRegister`)**
   - In **Books** mode, collapsed months stand vertically on the desk as `.book-spine-surface` raw-linen volumes whose thickness scales by entry volume (`68px` < 25 entries, `78px` for 25–59, `88px` for 60+). Each spine features top/bottom double-line `.book-spine-band` ridges, a recessed cream month plaque (`YYYY` / `MM` / `MMM`), vertical `writing-mode: vertical-rl` folio title, entry/day counters, and `6px` warning/error micro-squares. Hover lifts the volume `-6px`.
   - Clicking a spine opens it inline into a sticky `56px` charcoal `.book-open-cover`, scrollable day folio columns (`292px` compact / `324px` standard / `368px` wide) lined with `.paper-ruled` + `.ledger-spine` and numbered `№ 0001`, and a `14px` `.book-open-endcap`.

3. **Zero-Based Budget Envelopes (`EnvelopeCard`, `BudgetsPage`)**
   - Tactile `1px`-radius cream slips (`padding: 12px 14px 10px`) with a darker top edge (`--border-strong`, switching to `--accent-primary` on hover) and subtle `-2px` lift.
   - Houses a `7px` multi-layer metering bar: open track (`--bar-open`), slate assigned bar (`--bar-assigned`), terracotta spent fill (`--bar-spent`), diagonal `-45deg` hatched vermilion overspend gap (`.gap`), and a `2px` vertical target marker (`--bar-marker`).

4. **Ink-Plotter Data Visualizations (`src/lib/charts/`)**
   - D3-powered charts (`CashflowComboChart`, `NetWorthStackedChart`, `SankeyChart`, `TreemapChart`, `CalendarHeatmapChart`, `DimensionBarChart`, `FxHistoryChart`, `UpcomingRunwayChart`) wrapped in `ChartFrame` (dashed dividers, uppercase chart titles, valuation status stamps).
   - Instead of rainbow gradients, series distinguish themselves like a pen plotter using SVG `<pattern>` fills (`patterns.ts`): 45° black ink hatch, -45° accent blue hatch, vermilion crosshatch for liabilities, horizontal emerald lines, and muted stipple dots.

5. **Stamps, Status Toggles & Keycaps**
   - Accounting states (`Pending`, `FX`, `EOD PASS`, `EOD MISMATCH`, `FILTERED SCOPE`, `EDIT`/`NEW`/`REFUND`) use `rounded-[1.5px] border border-dashed` micro-stamps with `5px` square indicator pips (`rounded-[1px]`) rather than pill dots.
   - Keyboard shortcuts display in `.kbd` monochrome keycaps (`rounded-[1.5px] border border-border-strong bg-surface-subtle`).

## 5. Layout Principles

### Grid & Structure

- **Locked Application Shell:** The sidebar and page column share the viewport. The optional filter bar sits above the page stack. Each page uses the remaining width for its breakpoints and owns its scroll position.
- **Shared ledger paper.** Dashboard, Accounts, Analytics, Budgets and the day view of Transactions share one fixed cotton paper surface around the toolbar and page stack. The sheet has a `12px` desk margin, a thin border, a soft shadow and a `14px` binding strip on the left. Below `740px` of workspace width the margin shrinks to `5px` and the binding is hidden. Scroll the contents within this frame.
- **Centered report content**
  - *Dashboard:* `max-w-[1260px] p-4`, 2-column grid `lg:grid-cols-[minmax(0,1.55fr)_300px]` pairing the main ledger report with a `300px` right rail of clipped memo notes and audit cards.
  - *Accounts (Chart of Accounts):* `max-w-[1320px] p-3.5`, 2-column open ledger book (`lg:grid-cols-2`) split by a `3px` double-line center spine (`Assets / Liabilities / Equity` on the left; `Income / Expenses` on the right).
  - *Analytics:* `max-w-[1260px] p-4`, folder sub-tabs and vertically stacked dashed-border `ChartFrame` bands.
- **Account statement:** Keep the column headings fixed while entries scroll vertically. The headings and rows pan together below 864px. Hover reveals actions without moving amounts. Selection keeps the actions visible. Pressing a split or exchange reveals the journal below that row, and pressing again collapses it. Use immediate layout changes and native scrolling, including under reduced motion.
- **Horizontal Virtualized Folio Track (Transactions).** Books sit directly on the desk. Day cards sit on the shared sheet. Both use `12px` horizontal padding and `12px` inter-column gap (`DAY_COLUMN_GAP_PX`), where each day column scrolls vertically inside its own hidden-scrollbar rubber-band track.
- **Master-Detail Split Workspace (Budgets):** At `960px` of page width, a `3px` double rule separates the cash column (305 to 340px) from the envelope register. Both panes scroll on the same paper.

### Whitespace Strategy

- **Base Rhythm:** Built on a `4px` micro-grid and a `24px` vertical ledger-ruling cadence (`.paper-ruled`).
- **Compact Rem Scaling:** `html { font-size: 12.5px; }` keeps Tailwind spacing utilities (`p-3`, `gap-2`, `py-1.5`) tight and utilitarian for desktop accounting workflows without sacrificing legible `13px–15px` copy.
- **Breathing Through Rules, Not Void:** Density is high, yet scannable—whitespace is carved out via crisp `1px` dashed internal dividers, `3px` double accounting rules, `16px–20px` outer sheet margins, and `12px` desk channels between standing folios.

### Alignment & Visual Balance

- **Ledger Reading Axis:** Left-aligned labels, accounts, and memos balance against right-aligned `.num` tabular figures, bridged by dotted `.slip-dots` leader lines on summary rows.
- **Account Root Signifiers:** Five accounting roots pair consistent `5px × 5px` square color pips (`rounded-[1px]`) with matching accent text: Assets (Blue), Liabilities (Red), Equity (Muted Gray), Income (Emerald), Expenses (Ochre Amber).
- **Printer-to-Folio Choreography (`computePrinterAndTargetLayout`):** When the NO.80 PRESS dock opens on the Transactions register, the layout dynamically aligns the target day column flush-left of the printer with a `16px` gap on wide viewports (`left-of-center-printer`), minimally nudges the printer right on medium viewports (`paired-center`), or centers both on narrow screens (`center-overlap`).

### Responsive Behavior & Touch

- **Key Breakpoints:**
  - `≥ 1670px` / `1390px–1669px` / `≤ 1350px` — Multi-column budget envelope register grid scaling.
  - `1200px` — NO.80 PRESS widens from `396px` to `424px`; FilterBar switches to `xl` sizing (`1150px` wraps search to `basis-[70%]`).
  - `1024px` (`lg:`) — Dashboard 2-column split and Accounts 2-column open ledger book collapse to single-column vertical flow.
  - `960px` / `970px` — Budget workspace sidebar narrows to `305px` and gutter tightens to `12px`.
  - Below `1024px` window width the sidebar defaults to icons until a desktop preference is saved. Below `700px` of available page width the sidebar offers a filter toggle.
  - `760px` / `740px` — Budgets switches from 2-pane split to single-pane tabbed switcher (`44px` minimum touch-target height on pane buttons and dropdown options).
  - `430px` — Modal label-value grids (`86px 1fr`) stack vertically.
- **Reduced Motion:** Global `@media (prefers-reduced-motion: reduce)` collapses all animation and transition durations to `0.01ms !important` and disables WAAPI slip flight.

## 6. Design System Notes for Stitch Generation

### Language to Use

Use tactile, print-and-stationery vocabulary rather than generic software terms:
- **Atmosphere:** "warm archival bookkeeping desk," "cotton ledger paper with faint 24px horizontal ruling and a vermilion left margin line," "matte parchment backdrop," "cream carbon-copy receipt slips," "vintage typewriter headings with subtle ink bleed," "hairline dashed dividers and 3px double accounting rules."
- **Visual Guardrails:** Keep every surface flat, matte, and warm-neutral; avoid glassmorphism, backdrop blurs, neon or purple/violet accents, pill-shaped buttons, and large rounded corners (keep radii razor-crisp at `1.5px–3px`, reserving `8px` only for the printer bezel). Favor square `5px` status pips and pen-plotter SVG hatching over solid rainbow fills or gradients.

### Color References

- **Light ("Daylight Ledger"):** Warm Parchment Desk `#e2dcd0`, Cotton Ledger Paper `#f6f2e7`, Cream Carbon Slip `#fcfaf3`, Raw Linen Bookcloth `#ebe4d5`, Typewriter Charcoal Ink `#1c1916`, Sepia Carbon Ink `#514a41`, Weathered Pencil Gray `#665e52`, Carbon Ledger Blue `#1d4e85` (soft `#e6eff9`), Ledger Emerald `#186246` (soft `#e6f2ec`), Vermilion Audit Red `#b63024` (soft `#fae8e5`), Ochre Amber Stamp `#9e5614` (soft `#f9efe0`), Press Matte Bezel `#1d1c1a`.
- **Dark ("Lamp-Lit Study"):** Dark Desk `#11100f`, Night Ledger Paper `#181715`, Dark Carbon Slip `#211f1c`, Warm Ivory Ink `#efe9dc`, Secondary Sepia `#b8b0a1`, Accent Blue `#6aa8eb`, Emerald `#4ec493`, Vermilion `#eb6d60`, Amber `#e2a050`, Press Bezel `#0b0a09`.

### Component Prompts

1. **Dashboard Ledger Sheet & Pinned Memo:**
   > "Design a desktop financial overview in the YAP Daylight Ledger style on a Warm Parchment Desk (`#e2dcd0`). Place a centered Cotton Ledger Paper report (`#f6f2e7`) with a thin vermilion left margin line and `3px` double-rule divider beneath a `34px` Special Elite typewriter Net Worth figure in Typewriter Charcoal Ink (`#1c1916`), paired with a right-side Period Flow summary using dotted leader lines and Courier Prime tabular numbers in Ledger Emerald (`#186246`) and Ochre Amber (`#9e5614`). Beneath the double rule, show a minimalist pen-plotter monthly cashflow bar chart using solid emerald income bars and 45-degree ink-hatched expense bars. In a `300px` right column, place a ruled Cream Carbon Slip (`#fcfaf3`) memo card clipped by a brushed-metal paperclip at the top-right corner listing upcoming expenses."

2. **Horizontal Ledger Register & NO.80 PRESS Dock:**
   > "Create a double-entry transaction register styled as an analog bookkeeping desk (`#e2dcd0`). On the left, render standing Raw Linen Bookcloth (`#ebe4d5`) monthly ledger spines with double-line bookbinding bands, recessed cream month plaques, and vertical folio titles, next to an opened Charcoal Cover (`#282522`) expanding into `324px` ruled cotton-paper day columns with `22px` Special Elite date headers and `№ 0001` folio numbers. Inside each day column, stack crisp `2px`-radius Cream Carbon Slip (`#fcfaf3`) transaction cards topped with a `2px` charcoal ink border, dashed section rules, square `5px` account color pips, and dashed status stamps. Dock a stationary matte-black `NO.80 PRESS` (`#1d1c1a`) thermal printer at bottom-center with a recessed feed slot, glowing `#4ec493` LED, mechanical dark keycaps, and a serrated-edge cream receipt extruding upward."

3. **Zero-Based Budget Envelopes Workspace:**
   > "Build a two-pane Budgets workbench on Cotton Ledger Paper (`#f6f2e7`) divided by a `3px` double vertical rule. On the left Cream Carbon Slip (`#fcfaf3`) pane, display multi-currency Ready-to-Assign pools in Courier Prime tabular figures. On the right pane, arrange a grid of crisp `1px`-radius cream budget envelope slips with bold `19px` available balances in Ledger Emerald (`#186246`), each containing a `7px` layered horizontal progress meter combining a warm stone track (`#d9d3c5`), slate assigned fill (`#31659a`), terracotta spent bar (`#b4552b`), diagonal hatched red overspend segment (`#b63024`), and a `2px` vertical target tick."

### Incremental Iteration

- **Start with material layers first:** Lock the 3-step neutral ladder (`#e2dcd0` desk → `#f6f2e7` paper → `#fcfaf3` slip) and crisp `1.5px–3px` corners before adding data or charts.
- **Verify typographic voice:** Keep display numbers, folio dates, and memos in `Special Elite` (with subtle ink bleed), and reserve `Courier Prime` (`tabular-nums`) for every label, input, stamp, and monetary table.
- **Check accessibility and print-plotter restraint:** Ensure all primary text hits ≥ 7:1 contrast against paper/slips in both light and dark modes, swap heavy gradients or blurs for dashed hairlines and SVG hatching patterns, and verify that folder index tabs fuse seamlessly (`border-b-paper`) into the active sheet.
