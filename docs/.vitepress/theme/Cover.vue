<script setup lang="ts">
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'
import dashboard from '../../../assets/screenshot-dashboard.png'
import dashboardZh from '../../../assets/screenshot-dashboard-zh-CN.png'

const { lang } = useData()
const zh = computed(() => lang.value === 'zh-CN')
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
          <a :href="page('start')">{{ zh ? '快速开始' : 'Get started' }} <span>→</span></a>
          <a href="#ledger">{{ zh ? '查看示例账本' : 'View sample ledger' }}</a>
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
    <section id="ledger" class="preview" aria-labelledby="ledger-title">
      <div class="caption">
        <h2 id="ledger-title">{{ zh ? '示例账本' : 'Sample ledger' }}</h2>
        <a :href="page('start') + '#sample'">{{ zh ? '在本机打开副本' : 'Open a local copy' }} →</a>
      </div>
      <a :href="page('reports')">
        <img :src="zh ? dashboardZh : dashboard" width="1360" height="860" loading="lazy"
          :alt="zh ? '查看净资产、现金流和汇率报告' : 'Explore net worth, cash flow and exchange rates'">
      </a>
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
