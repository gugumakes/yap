<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useData, withBase } from 'vitepress'
const { lang } = useData()
const zh = computed(() => lang.value === 'zh-CN')
const demoUrl = computed(() => withBase('/demo/?lang=' + (zh.value ? 'zh-CN' : 'en-US')))
const frame = ref<HTMLElement>()
const scale = ref(1)
const session = ref(0)
let resize: ResizeObserver

// Give the desktop app a stable viewport, even on narrow screens.
onMounted(() => {
  resize = new ResizeObserver(([entry]) => {
    scale.value = entry.contentRect.width / 1200
  })
  resize.observe(frame.value!)
})
onUnmounted(() => resize.disconnect())

const page = (slug: string) => withBase((zh.value ? '/zh/' : '/') + slug + '.html')
const topics = [
  ['accounts', 'How accounts work', '读懂账户余额'],
  ['plans', 'Split a purchase into installments', '把一笔消费分成多期'],
  ['budgets', 'Budget across currencies', '用多种货币做预算'],
  ['workspace', 'Back up your ledger', '备份与恢复账本'],
]
</script>

<template>
  <main class="cover">
    <div class="front">
      <section class="pitch">
        <p class="kicker">{{ zh ? 'YAP  /  桌面记账手册' : 'YAP  /  DESKTOP BOOKKEEPING' }}</p>
        <h1>Yet Another<br><span>Penny.</span></h1>
        <p class="lede">{{ zh ? '一本留在自己电脑上的多币种复式账本。每个月的流水，都是一个可以直接打开的纯文本文件。' : 'Double-entry bookkeeping across currencies. Your ledger stays on your computer, one plain-text file per month.' }}</p>
        <div class="actions">
          <a href="#demo">{{ zh ? '在线试用' : 'Try the demo' }} <span>↓</span></a>
          <a :href="page('start')">{{ zh ? '快速开始' : 'Get started' }}</a>
        </div>
      </section>
      <div class="desk">
        <a class="slip" :href="page('transactions')">
          <img :src="withBase('/yap.svg')" alt="" width="88" height="90">
          <strong>{{ zh ? '午餐' : 'Lunch for one' }}</strong>
          <div class="line"><span>NO. 0001</span><span>CNY</span></div>
          <div class="line"><span>Expenses:Dining</span><b>+35.00</b></div>
          <div class="line"><span>Assets:Cash</span><b>−35.00</b></div>
          <div class="line sum"><span>{{ zh ? '合计' : 'TOTAL' }}</span><b>0.00</b></div>
          <div class="line stamp"><i></i><span>{{ zh ? '已平衡' : 'BALANCED' }}</span></div>
        </a>
      </div>
    </div>
    <section id="demo" class="preview" aria-labelledby="demo-title">
      <div class="caption">
        <h2 id="demo-title">{{ zh ? '在线试用' : 'Live demo' }}</h2>
        <div class="controls">
          <button type="button" @click="session++">{{ zh ? '重置示例' : 'Reset demo' }}</button>
          <a :href="demoUrl" target="_blank" rel="noopener">{{ zh ? '新窗口试用' : 'Open in new tab' }} ↗</a>
        </div>
      </div>
      <p>{{ zh ? '试着记一笔午餐费。请用虚构数据，刷新或重置后修改会清空。' : 'Try recording lunch. Use sample data only. Reloading or resetting clears your edits.' }}</p>
      <div ref="frame" class="frame">
        <iframe
          :key="session"
          :src="demoUrl"
          :title="zh ? 'YAP 交互式示例账本' : 'Interactive YAP sample ledger'"
          width="1200"
          height="750"
          loading="lazy"
          :style="{ transform: 'scale(' + scale + ')' }"
        />
      </div>
    </section>
    <section class="topics">
      <h2>{{ zh ? '常用指南' : 'From the manual' }}</h2>
      <a v-for="(topic, i) in topics" :key="topic[0]" :href="page(topic[0])">
        <small>0{{ i + 1 }}</small>{{ topic[zh ? 2 : 1] }} <span>→</span>
      </a>
    </section>
    <footer>YAP · GUGUMAKES <a href="https://github.com/gugumakes/yap">GitHub ↗</a></footer>
  </main>
</template>

<style scoped src="./cover.css"></style>
