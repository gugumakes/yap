<script setup lang="ts">
import { computed, ref } from 'vue'
import { useData, withBase } from 'vitepress'
import dashboard from '../../../assets/screenshot-dashboard.png'
import entry from '../../../assets/screenshot-create.png'

const { lang } = useData()
const zh = computed(() => lang.value === 'zh-CN')
const showingEntry = ref(true)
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
          <a :href="page('intro')">{{ zh ? '阅读手册' : 'Read the guide' }}</a>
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
    <section class="preview">
      <div class="caption">
        <h2>{{ zh ? '示例账本' : 'Sample ledger' }}</h2>
        <div>
          <button :aria-pressed="showingEntry" @click="showingEntry = true">{{ zh ? '交易' : 'Transactions' }}</button>
          <button :aria-pressed="!showingEntry" @click="showingEntry = false">{{ zh ? '概览' : 'Dashboard' }}</button>
        </div>
      </div>
      <a :href="page(showingEntry ? 'transactions' : 'reports')">
        <img :src="showingEntry ? entry : dashboard" :alt="showingEntry ? (zh ? '流水与交易录入表单' : 'The register and posting form') : (zh ? '资产与现金流概览' : 'Balances and cash flow')">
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
