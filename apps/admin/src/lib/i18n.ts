import { SHADOW_LANGUAGE_STORAGE_KEY } from '@shadowob/ui/views/preferences'
import i18n from 'i18next'
import LanguageDetector from 'i18next-browser-languagedetector'
import { initReactI18next } from 'react-i18next'

const messages = {
  'zh-CN': {
    allTypes: '全部类型',
    user: '普通用户',
    bot: '机器人',
    botManagement: '机器人管理',
    searchBots: '按名称、用户名、邮箱或所有者搜索机器人',
    deleteBot: '确定要删除此机器人吗？',
    noBots: '暂无机器人',
    remove: '删除',
    cancel: '取消',
    confirm: '确定',
  },
  'zh-TW': {
    allTypes: '所有類型',
    user: '一般使用者',
    bot: '機器人',
    botManagement: '機器人管理',
    searchBots: '依名稱、使用者名稱、電子郵件或擁有者搜尋機器人',
    deleteBot: '確定要刪除此機器人嗎？',
    noBots: '目前沒有機器人',
    remove: '刪除',
    cancel: '取消',
    confirm: '確定',
  },
  en: {
    allTypes: 'All types',
    user: 'User',
    bot: 'Bot',
    botManagement: 'Manage bots',
    searchBots: 'Search bots by name, username, email or owner',
    deleteBot: 'Delete this bot?',
    noBots: 'No bots found',
    remove: 'Delete',
    cancel: 'Cancel',
    confirm: 'Confirm',
  },
  ja: {
    allTypes: 'すべての種類',
    user: '一般ユーザー',
    bot: 'ボット',
    botManagement: 'ボット管理',
    searchBots: '名前、ユーザー名、メールアドレス、所有者でボットを検索',
    deleteBot: 'このボットを削除しますか？',
    noBots: 'ボットが見つかりません',
    remove: '削除',
    cancel: 'キャンセル',
    confirm: '確認',
  },
  ko: {
    allTypes: '모든 유형',
    user: '일반 사용자',
    bot: '봇',
    botManagement: '봇 관리',
    searchBots: '이름, 사용자 이름, 이메일 또는 소유자로 봇 검색',
    deleteBot: '이 봇을 삭제하시겠어요?',
    noBots: '봇이 없습니다',
    remove: '삭제',
    cancel: '취소',
    confirm: '확인',
  },
}

void i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: Object.fromEntries(
      Object.entries(messages).map(([locale, translation]) => [locale, { translation }]),
    ),
    fallbackLng: 'zh-CN',
    initAsync: false,
    interpolation: { escapeValue: false },
    detection: {
      order: ['localStorage', 'navigator'],
      lookupLocalStorage: SHADOW_LANGUAGE_STORAGE_KEY,
      caches: [],
    },
  })
