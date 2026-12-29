import { useI18n } from '@rspress/core/runtime'
import { handleAppEntryClick } from '../home/app-entry'

export function DesktopDownloadPage({ lang }: { lang: 'zh' | 'en' }) {
  const t = useI18n()
  return (
    <main className="desktop-download-page shadow-page" data-lang={lang}>
      <section className="desktop-download-hero">
        <div className="desktop-download-hero-copy">
          <h1>{t('download.desktop.title')}</h1>
          <p>{t('download.desktop.subtitle')}</p>
          <div className="desktop-download-actions">
            <a
              href="/app/discover"
              className="desktop-download-primary"
              onClick={handleAppEntryClick}
            >
              {t('download.desktop.openWeb')}
            </a>
          </div>
        </div>
      </section>
    </main>
  )
}
