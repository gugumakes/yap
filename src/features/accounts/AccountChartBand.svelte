<script lang="ts">
  import type { AccountRootType } from '../../api/types';
  import { formatAxisTick } from '../../lib/chart';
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

  const stepChartGeom = $derived.by(() => {
    const pts = metrics.stepPoints;
    if (pts.length < 2) return null;
    const W = 680;
    const H = 96;
    const padL = 48;
    const padR = 16;
    const padT = 12;
    const padB = 20;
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
    const W = 680;
    const H = 96;
    const padL = 48;
    const padR = 16;
    const padT = 16;
    const padB = 20;
    const maxV = Math.max(...bars.map((b) => b.value), metrics.monthlyAvg, 1) * 1.15;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const slotW = plotW / bars.length;
    const barW = Math.min(54, Math.max(16, slotW * 0.56));
    const yAt = (v: number) => padT + (1 - v / maxV) * plotH;

    const rects = bars.map((b, idx) => {
      const cx = padL + slotW * idx + slotW / 2;
      const y = yAt(b.value);
      const h = Math.max(2, H - padB - y);
      return {
        ...b,
        x: cx - barW / 2,
        cx,
        y,
        w: barW,
        h,
        isRecent: idx >= bars.length - 3,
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
      avgY: yAt(metrics.monthlyAvg),
      avgLabel: formatAxisTick(metrics.monthlyAvg),
      topLabel: formatAxisTick(maxV),
    };
  });
</script>

{#if (isFlow && flowChartGeom) || (!isFlow && stepChartGeom)}
  <div class="border-b border-border bg-surface px-4 py-2">
    <div class="mb-1 flex items-center justify-between text-[10.5px] text-ink-muted">
      <span class="font-semibold text-ink">
        {#if isFlow}
          Monthly {rootType === 'expenses' ? 'Spend' : 'Income'} Cadence · {metrics.primaryCurrency}
        {:else}
          Running Balance Trajectory · {metrics.primaryCurrency}
        {/if}
      </span>
      <div class="flex items-center gap-3 font-mono text-[10px]">
        {#if isFlow}
          <span class="text-warning"
            >— — Avg {metrics.monthlyAvgFormatted} {metrics.primaryCurrency}/mo</span
          >
        {:else}
          <span class="inline-flex items-center gap-1"
            ><span class="h-1.5 w-1.5 rounded-full bg-ink"></span>EOD</span
          >
          <span class="inline-flex items-center gap-1"
            ><span class="h-1.5 w-1.5 rounded-full bg-positive"></span>Pass</span
          >
          <span class="inline-flex items-center gap-1"
            ><span class="h-1.5 w-1.5 rounded-full bg-negative"></span>Mismatch</span
          >
        {/if}
        <button
          type="button"
          onclick={onHide}
          class="rounded-[2px] px-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
          title="Hide chart"
        >
          Hide
        </button>
      </div>
    </div>

    {#if isFlow && flowChartGeom}
      <svg
        viewBox="0 0 {flowChartGeom.W} {flowChartGeom.H}"
        class="h-[96px] w-full"
        role="img"
        aria-label="Monthly flow bar chart"
      >
        <line
          x1={flowChartGeom.padL}
          y1={flowChartGeom.padT}
          x2={flowChartGeom.W - flowChartGeom.padR}
          y2={flowChartGeom.padT}
          stroke="var(--border-default)"
          stroke-width="1"
          stroke-dasharray="2 2"
        />
        <line
          x1={flowChartGeom.padL}
          y1={flowChartGeom.avgY}
          x2={flowChartGeom.W - flowChartGeom.padR}
          y2={flowChartGeom.avgY}
          stroke="var(--semantic-warning)"
          stroke-width="1"
          stroke-dasharray="4 3"
          opacity="0.75"
        />
        <line
          x1={flowChartGeom.padL}
          y1={flowChartGeom.H - flowChartGeom.padB}
          x2={flowChartGeom.W - flowChartGeom.padR}
          y2={flowChartGeom.H - flowChartGeom.padB}
          stroke="var(--border-default)"
          stroke-width="1"
        />
        <text
          x={flowChartGeom.padL - 6}
          y={flowChartGeom.padT + 3}
          text-anchor="end"
          fill="var(--text-muted)"
          class="num"
          font-size="9"
        >
          {flowChartGeom.topLabel}
        </text>
        <text
          x={flowChartGeom.padL - 6}
          y={flowChartGeom.avgY + 3}
          text-anchor="end"
          fill="var(--semantic-warning)"
          class="num"
          font-size="9"
        >
          {flowChartGeom.avgLabel}
        </text>
        <text
          x={flowChartGeom.padL - 6}
          y={flowChartGeom.H - flowChartGeom.padB + 3}
          text-anchor="end"
          fill="var(--text-muted)"
          class="num"
          font-size="9"
        >
          0
        </text>

        {#each flowChartGeom.rects as bar (bar.month)}
          <rect
            x={bar.x}
            y={bar.y}
            width={bar.w}
            height={bar.h}
            rx="1.5"
            fill="var(--text-primary)"
            opacity={bar.isLatest ? 0.92 : bar.isRecent ? 0.65 : 0.25}
          >
            <title>{bar.month}: {bar.formatted} {metrics.primaryCurrency}</title>
          </rect>
          <text
            x={bar.cx}
            y={Math.max(10, bar.y - 3)}
            text-anchor="middle"
            fill="var(--text-secondary)"
            class="num"
            font-size="8.5"
          >
            {bar.formatted}
          </text>
          <text
            x={bar.cx}
            y={flowChartGeom.H - 5}
            text-anchor="middle"
            fill="var(--text-muted)"
            class="num"
            font-size="9"
          >
            {bar.month}
          </text>
        {/each}
      </svg>
    {:else if !isFlow && stepChartGeom}
      <svg
        viewBox="0 0 {stepChartGeom.W} {stepChartGeom.H}"
        class="h-[96px] w-full"
        role="img"
        aria-label="Account step balance chart"
      >
        {#each stepChartGeom.gridLines as gl (gl.y)}
          <line
            x1={stepChartGeom.padL}
            y1={gl.y}
            x2={stepChartGeom.W - stepChartGeom.padR}
            y2={gl.y}
            stroke="var(--border-default)"
            stroke-width="1"
            stroke-dasharray="2 2"
          />
          <text
            x={stepChartGeom.padL - 6}
            y={gl.y + 3}
            text-anchor="end"
            fill="var(--text-muted)"
            class="num"
            font-size="9"
          >
            {gl.label}
          </text>
        {/each}

        <path d={stepChartGeom.areaPath} fill="var(--text-primary)" fill-opacity="0.045" />
        <path
          d={stepChartGeom.stepPath}
          fill="none"
          stroke="var(--text-primary)"
          stroke-width="1.5"
        />

        {#each stepChartGeom.coords as pt (pt.date)}
          <circle
            cx={pt.x}
            cy={pt.y}
            r={pt.assertion ? 3.5 : 2}
            fill={pt.assertion === 'pass'
              ? 'var(--semantic-positive)'
              : pt.assertion === 'fail'
                ? 'var(--semantic-negative)'
                : 'var(--text-primary)'}
            stroke={pt.assertion ? 'var(--bg-surface)' : 'none'}
            stroke-width="1.5"
          >
            <title>{pt.date}: {pt.formatted} {metrics.primaryCurrency}</title>
          </circle>
          {#if pt.showLabel}
            <text
              x={pt.x}
              y={stepChartGeom.H - 5}
              text-anchor="middle"
              fill="var(--text-muted)"
              class="num"
              font-size="8.5"
            >
              {pt.date.slice(5)}
            </text>
          {/if}
        {/each}
      </svg>
    {/if}
  </div>
{/if}
