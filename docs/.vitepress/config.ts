import { defineConfig, type DefaultTheme } from 'vitepress'

const chapters = [
  ['Start here', '从这里开始', [
    ['intro', 'About YAP', '认识 YAP'],
    ['start', 'Get started', '快速开始'],
    ['accounts', 'Accounts & balances', '账户与余额'],
  ]],
  ['The ledger', '日常记账', [
    ['transactions', 'Record a payment', '记录交易'],
    ['plans', 'Installments & refunds', '分期、重复与退款'],
    ['budgets', 'Envelope budgets', '信封预算'],
    ['reports', 'Search & reports', '搜索与报表'],
    ['workspace', 'Backup & sync', '备份与同步'],
  ]],
  ['Reference', '参考手册', [
    ['keys', 'Keyboard shortcuts', '快捷键'],
    ['files', 'TOML files', 'TOML 文件'],
    ['faq', 'Troubleshooting', '常见问题'],
    ['development', 'Development', '开发指南'],
  ]],
] as const

function navigation(zh: boolean): DefaultTheme.Config {
  const prefix = zh ? '/zh/' : '/'
  const sidebar = chapters.map(group => ({
    text: group[zh ? 1 : 0],
    items: group[2].map(item => ({ text: item[zh ? 2 : 1], link: prefix + item[0] })),
  }))
  return {
    sidebar,
    nav: [
      { text: zh ? '使用手册' : 'Guide', link: prefix + 'intro' },
      { text: zh ? '参考' : 'Reference', link: prefix + 'keys' },
      { text: zh ? '常见问题' : 'FAQ', link: prefix + 'faq' },
    ],
    ...(zh && {
      outline: { label: '本页目录' },
      docFooter: { prev: '上一页', next: '下一页' },
      sidebarMenuLabel: '目录', returnToTopLabel: '回到顶部', darkModeSwitchLabel: '深色模式',
      langMenuLabel: '切换语言', skipToContentLabel: '跳至正文',
    }),
  }
}

export default defineConfig({
  title: 'YAP',
  description: 'A desktop guide to multi-currency, double-entry bookkeeping with local TOML files.',
  base: process.env.DOCS_BASE || '/',
  head: [['link', { rel: 'icon', href: '/yap.svg' }]],
  sitemap: { hostname: 'https://yap.gugumakes.com' },
  locales: {
    root: { label: 'English', lang: 'en', themeConfig: navigation(false) },
    zh: {
      label: '简体中文', lang: 'zh-CN', description: 'YAP 桌面记账手册。学习复式记账、多币种预算与本地账本管理。',
      themeConfig: navigation(true),
    },
  },
  themeConfig: {
    logo: '/yap.svg',
    socialLinks: [{ icon: 'github', link: 'https://github.com/gugumakes/yap' }],
    search: {
      provider: 'local',
      options: {
        miniSearch: {
          options: {
            // VitePress serializes this function for the browser as well as the build.
            tokenize: (text: string) => [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(text)]
              .filter(part => part.isWordLike).map(part => part.segment),
          },
        },
        locales: {
          zh: { translations: {
            button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
            modal: {
              noResultsText: '没有找到相关内容', resetButtonTitle: '清空搜索',
              displayDetails: '显示详情', backButtonTitle: '关闭搜索',
              footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' },
            },
          } },
        },
      },
    },
  },
})
