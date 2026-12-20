<script lang="ts">
  import { t } from '../../lib/i18n/index.svelte';
  import type { AccountRootType } from '../../api/types';
  import { formatAxisTick } from '../../lib/chart';
  import ChartTooltip, { type TooltipMetricRow } from '../../lib/charts/ChartTooltip.svelte';
  import { getInkPatterns, nextChartUid } from '../../lib/charts/patterns';
  import type { AccountPeriodMetrics } from './accountAnalysis';

  let {
    isFlow,
    rootType,
    metrics,
    onHide,
  }: {
    isFlow: boolean;
    rootType: AccountRootType;
    metrics: AccountPeriodMetrics;
    onHide: () => void;
  } = $props();

  const patterns = getInkPatterns(nextChartUid('account-band'));

  type HoveredBandTip =
    | {
        kind: 'flow';
        x: number;
        y: number;
        anchorEl: Element | null;
        month: string;
        formatted: string;
      }
    | {
        kind: 'step';
        x: number;
        y: number;
        anchorEl: Element | null;
        date: string;
        formatted: string;
        assertion: 'pass' | 'fail' | null;
      };

  let hoveredTip = $state<HoveredBandTip | null>(null);
  let chartWrapEl = $state<HTMLDivElement | null>(null);
  let chartWidth = $state(680);

  $effect(() => {
    const el = chartWrapEl;
    if (!el) return;
    const syncWidth = () => {
      const measured = el.clientWidth;
      chartWidth = measured > 0 ? measured : 680;
    };
    syncWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      syncWidth();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  });

  const tooltipRows = $derived.by<TooltipMetricRow[]>(() => {
    if (!hoveredTip) return [];
    if (hoveredTip.kind === 'flow') {
      return [
        {
          label: t('Period avg'),
          value: `${metrics.monthlyAvgFormatted} ${metrics.primaryCurrency}/mo`,
          tone: 'warning',
        },
      ];
    }
    if (!hoveredTip.assertion) return [];
    return [
      {
        label: t('EOD Assertion'),
        value: hoveredTip.assertion === 'pass' ? t('VERIFIED PASS') : t('MISMATCH'),
        tone: hoveredTip.assertion === 'pass' ? 'positive' : 'negative',
        dotClass: hoveredTip.assertion === 'pass' ? 'bg-positive' : 'bg-negative',
      },
    ];
  });

  const stepChartGeom = $derived.by(() => {
    const pts = metrics.stepPoints;
    if (pts.length < 2) return null;
    const W = Math.max(320, chartWidth);
    const H = 104;
    const padL = 52;
    const padR = 16;
    const padT = 14;
    const padB = 22;
    const vals = pts.map((p) => p.value);
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = Math.max(maxV - minV, 1);
    const yMin = minV - span * 0.14;
    const yMax = maxV + span * 0.14;

    const xAt = (i: number) => padL + (i / (pts.length - 1)) * (W - padL - padR);
    const yAt = (v: number) => padT + (1 - (v - yMin) / (yMax - yMin)) * (H - padT - padB);

    let stepPath = '';
    const coords = pts.map((p, i) => {
      const x = xAt(i);
      const y = yAt(p.value);
      if (i === 0) {
        stepPath += `M ${x.toFixed(1)} ${y.toFixed(1)}`;
      } else {
        const prevY = yAt(pts[i - 1]!.value);
        stepPath += ` L ${x.toFixed(1)} ${prevY.toFixed(1)} L ${x.toFixed(1)} ${y.toFixed(1)}`;
      }
      return {
        ...p,
        x,
        y,
        showLabel:
          i === 0 || i === pts.length - 1 || i % Math.max(1, Math.floor(pts.length / 5)) === 0,
      };
    });

    const areaPath = `${stepPath} L ${xAt(pts.length - 1).toFixed(1)} ${(H - padB).toFixed(1)} L ${xAt(0).toFixed(1)} ${(H - padB).toFixed(1)} Z`;

    const gridLines = [yMin, (yMin + yMax) / 2, yMax].map((gv) => ({
      y: yAt(gv),
      label: formatAxisTick(gv),
    }));

    return { W, H, padL, padR, padB, stepPath, areaPath, coords, gridLines };
  });

  const flowChartGeom = $derived.by(() => {
    const bars = metrics.monthlyBars;
    if (bars.length === 0) return null;
    const W = Math.max(320, chartWidth);
    const H = 104;
    const padL = 52;
    const padR = 16;
    const padT = 18;
    const padB = 22;
    const maxV = Math.max(...bars.map((b) => b.value), metrics.monthlyAvg, 1) * 1.15;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slotW = plotW / bars.length;
    const barW = Math.min(52, Math.max(16, slotW * 0.54));
    const yAt = (v: number) => padT + (1 - v / maxV) * plotH;

    const rects = bars.map((b, idx) => {
      const cx = padL + slotW * idx + slotW / 2;
      const y = yAt(b.value);
      const h = b.value > 0 ? Math.max(2, H - padB - y) : 0;
      const clampedY = b.value > 0 ? Math.min(y, H - padB - h) : H - padB;
      return {
        ...b,
        x: cx - barW / 2,
        cx,
        y: clampedY,
        w: barW,
        h,
        isLatest: idx === bars.length - 1,
      };
    });

    return {
      W,
      H,
      padL,
      padR,
      padT,
      padB,
      rects,
      showAvg: metrics.monthlyAvg > 0,
      avgY: yAt(metrics.monthlyAvg),
      avgLabel: formatAxisTick(metrics.monthlyAvg),
      topLabel: formatAxisTick(maxV),
    };
  });
</script>

{#if (isFlow && flowChartGeom) || (!isFlow && stepChartGeom)}
  <div class="border-b border-dashed border-border bg-paper px-4 py-2">
    <div class="mb-1 flex items-center justify-between text-caption text-ink-muted">
      <span class="font-bold uppercase tracking-[0.06em] text-ink">
        {#if isFlow}
          {t(
            'Monthly {0} Plot · {1}',
            rootType === 'expenses' ? t('Spend') : t('Income'),
            metrics.primaryCurrency,
          )}
        {:else}
          {t('Running Balance Step Plot · {0}', metrics.primaryCurrency)}
        {/if}
      </span>
      <div class="num flex items-center gap-3 text-caption">
        {#if isFlow}
          <span class="font-bold text-warning"
            >{t('- - Avg {0} {1}/mo', metrics.monthlyAvgFormatted, metrics.primaryCurrency)}</span
          >
        {:else}
          <span class="inline-flex items-center gap-1"
            ><span class="h-[5px] w-[5px] border border-ink bg-paper"></span>{t('Step')}</span
          >
          <span class="inline-flex items-center gap-1"
            ><span class="h-[5px] w-[5px] bg-positive"></span>{t('EOD Pass')}</span
          >
          <span class="inline-flex items-center gap-1"
            ><span class="h-[5px] w-[5px] bg-negative"></span>{t('Mismatch')}</span
          >
        {/if}
        <button
          type="button"
          onclick={onHide}
          class="rounded-[1.5px] border border-border bg-slip px-1.5 py-[1px] text-caption font-bold uppercase text-ink-muted hover:text-ink"
          title={t('Hide chart')}
        >
          {t('Hide')}
        </button>
      </div>
    </div>

    <div bind:this={chartWrapEl} class="w-full" data-testid="account-chart-band">
      {#if isFlow && flowChartGeom}
        <svg
          viewBox="0 0 {flowChartGeom.W} {flowChartGeom.H}"
          class="h-[104px] w-full"
          role="img"
          aria-label={t('Monthly flow bar chart')}
          onmouseleave={() => (hoveredTip = null)}
        >
          <defs>
            <pattern
              id={patterns.hatch45.id}
              width="5"
              height="5"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <rect width="5" height="5" fill="var(--bg-paper)" />
              <line x1="0" y1="0" x2="0" y2="5" stroke="var(--text-primary)" stroke-width="1.35" />
            </pattern>
          </defs>

          <line
            x1={flowChartGeom.padL}
            y1={flowChartGeom.padT}
            x2={flowChartGeom.W - flowChartGeom.padR}
            y2={flowChartGeom.padT}
            stroke="var(--border-default)"
            stroke-width="1"
            stroke-dasharray="2 3"
          />
          {#if flowChartGeom.showAvg}
            <line
              x1={flowChartGeom.padL}
              y1={flowChartGeom.avgY}
              x2={flowChartGeom.W - flowChartGeom.padR}
              y2={flowChartGeom.avgY}
              stroke="var(--semantic-warning)"
              stroke-width="1"
              stroke-dasharray="4 3"
            />
          {/if}
          <line
            x1={flowChartGeom.padL}
            y1={flowChartGeom.H - flowChartGeom.padB}
            x2={flowChartGeom.W - flowChartGeom.padR}
            y2={flowChartGeom.H - flowChartGeom.padB}
            stroke="var(--border-strong)"
            stroke-width="1"
          />
          <text
            x={flowChartGeom.padL - 6}
            y={flowChartGeom.padT + 3}
            text-anchor="end"
            fill="var(--text-muted)"
            class="num"
            font-size="var(--text-caption)"
          >
            {flowChartGeom.topLabel}
          </text>
          {#if flowChartGeom.showAvg}
            <text
              x={flowChartGeom.padL - 6}
              y={flowChartGeom.avgY + 3}
              text-anchor="end"
              fill="var(--semantic-warning)"
              class="num"
              font-size="var(--text-caption)"
            >
              {flowChartGeom.avgLabel}
            </text>
          {/if}
          <text
            x={flowChartGeom.padL - 6}
            y={flowChartGeom.H - flowChartGeom.padB + 3}
            text-anchor="end"
            fill="var(--text-muted)"
            class="num"
            font-size="var(--text-caption)"
          >
            0
          </text>

          {#each flowChartGeom.rects as bar (bar.month)}
            <!-- Keyboard focus opens the same monthly flow inspector as pointer hover. -->
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <g
              role="group"
              tabindex="0"
              aria-label="{bar.month}: {bar.formatted} {metrics.primaryCurrency}"
              data-account-flow-bar={bar.month}
              onfocus={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                hoveredTip = {
                  kind: 'flow',
                  x: rect.left + rect.width / 2,
                  y: rect.top,
                  anchorEl: e.currentTarget,
                  month: bar.month,
                  formatted: bar.formatted,
                };
              }}
              onblur={() => {
                hoveredTip = null;
              }}
              onmouseenter={(e) => {
                hoveredTip = {
                  kind: 'flow',
                  x: e.clientX,
                  y: e.clientY,
                  anchorEl: null,
                  month: bar.month,
                  formatted: bar.formatted,
                };
              }}
              onmousemove={(e) => {
                hoveredTip = {
                  kind: 'flow',
                  x: e.clientX,
                  y: e.clientY,
                  anchorEl: null,
                  month: bar.month,
                  formatted: bar.formatted,
                };
              }}
            >
              <rect
                x={bar.x}
                y={flowChartGeom.padT}
                width={bar.w}
                height={flowChartGeom.H - flowChartGeom.padT - flowChartGeom.padB}
                fill="transparent"
              />
              <rect
                x={bar.x}
                y={bar.y}
                width={bar.w}
                height={bar.h}
                rx="0"
                fill={bar.isLatest ? 'var(--text-primary)' : `url(#${patterns.hatch45.id})`}
                stroke="var(--text-primary)"
                stroke-width={bar.h > 0 ? '1' : '0'}
              />
              <text
                x={bar.cx}
                y={Math.max(11, bar.y - 4)}
                text-anchor="middle"
                fill="var(--text-secondary)"
                class="num"
                font-size="var(--text-caption)"
              >
                {bar.formatted}
              </text>
              <text
                x={bar.cx}
                y={flowChartGeom.H - 5}
                text-anchor="middle"
                fill="var(--text-muted)"
                class="num"
                font-size="var(--text-caption)"
              >
                {bar.month}
              </text>
            </g>
          {/each}
        </svg>
      {:else if !isFlow && stepChartGeom}
        <svg
          viewBox="0 0 {stepChartGeom.W} {stepChartGeom.H}"
          class="h-[104px] w-full"
          role="img"
          aria-label={t('Account step balance chart')}
          onmouseleave={() => (hoveredTip = null)}
        >
          {#each stepChartGeom.gridLines as gl (gl.y)}
            <line
              x1={stepChartGeom.padL}
              y1={gl.y}
              x2={stepChartGeom.W - stepChartGeom.padR}
              y2={gl.y}
              stroke="var(--border-default)"
              stroke-width="1"
              stroke-dasharray="2 3"
            />
            <text
              x={stepChartGeom.padL - 6}
              y={gl.y + 3}
              text-anchor="end"
              fill="var(--text-muted)"
              class="num"
              font-size="var(--text-caption)"
            >
              {gl.label}
            </text>
          {/each}

          <path d={stepChartGeom.areaPath} fill="var(--text-primary)" fill-opacity="0.04" />
          <path
            d={stepChartGeom.stepPath}
            fill="none"
            stroke="var(--text-primary)"
            stroke-width="1.75"
          />

          {#each stepChartGeom.coords as pt (pt.date)}
            {@const sz = pt.assertion ? 6 : 5}
            <!-- Keyboard focus opens the same balance point inspector as pointer hover. -->
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <g
              role="group"
              tabindex="0"
              aria-label="{pt.date}: {pt.formatted} {metrics.primaryCurrency}{pt.assertion
                ? t(' (EOD {0})', pt.assertion)
                : ''}"
              data-account-step-point={pt.date}
              onfocus={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                hoveredTip = {
                  kind: 'step',
                  x: rect.left + rect.width / 2,
                  y: rect.top,
                  anchorEl: e.currentTarget,
                  date: pt.date,
                  formatted: pt.formatted,
                  assertion: pt.assertion ?? null,
                };
              }}
              onblur={() => {
                hoveredTip = null;
              }}
              onmouseenter={(e) => {
                hoveredTip = {
                  kind: 'step',
                  x: e.clientX,
                  y: e.clientY,
                  anchorEl: null,
                  date: pt.date,
                  formatted: pt.formatted,
                  assertion: pt.assertion ?? null,
                };
              }}
              onmousemove={(e) => {
                hoveredTip = {
                  kind: 'step',
                  x: e.clientX,
                  y: e.clientY,
                  anchorEl: null,
                  date: pt.date,
                  formatted: pt.formatted,
                  assertion: pt.assertion ?? null,
                };
              }}
            >
              <circle cx={pt.x} cy={pt.y} r="9" fill="transparent" />
              <rect
                x={pt.x - sz / 2}
                y={pt.y - sz / 2}
                width={sz}
                height={sz}
                rx="0"
                fill={pt.assertion === 'pass'
                  ? 'var(--semantic-positive)'
                  : pt.assertion === 'fail'
                    ? 'var(--semantic-negative)'
                    : 'var(--bg-paper)'}
                stroke={pt.assertion === 'pass'
                  ? 'var(--semantic-positive)'
                  : pt.assertion === 'fail'
                    ? 'var(--semantic-negative)'
                    : 'var(--text-primary)'}
                stroke-width="1.5"
              />
            </g>
            {#if pt.showLabel}
              <text
                x={pt.x}
                y={stepChartGeom.H - 5}
                text-anchor="middle"
                fill="var(--text-muted)"
                class="num"
                font-size="var(--text-caption)"
              >
                {pt.date.slice(5)}
              </text>
            {/if}
          {/each}
        </svg>
      {/if}
    </div>

    <ChartTooltip
      open={hoveredTip !== null}
      x={hoveredTip?.x ?? 0}
      y={hoveredTip?.y ?? 0}
      anchorEl={hoveredTip?.anchorEl ?? null}
      title={hoveredTip ? (hoveredTip.kind === 'flow' ? hoveredTip.month : hoveredTip.date) : ''}
      subtitle={hoveredTip?.kind === 'flow'
        ? rootType === 'expenses'
          ? t('MONTHLY SPEND')
          : t('MONTHLY INCOME')
        : t('RUNNING BALANCE')}
      primaryText={hoveredTip ? `${hoveredTip.formatted} ${metrics.primaryCurrency}` : null}
      primaryTone={hoveredTip?.kind === 'step' && hoveredTip.assertion === 'fail'
        ? 'negative'
        : hoveredTip?.kind === 'step' && hoveredTip.assertion === 'pass'
          ? 'positive'
          : 'default'}
      rows={tooltipRows}
    />
  </div>
{/if}
