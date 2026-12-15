import { lazy, Suspense } from 'react'
import { useDialog } from './ui'

// Сами модули браузер запоминает. Предзагрузка не монтирует страницы и не запрашивает операции.
// У разбора и QR есть входы и без «Настроек», поэтому при открытии они умеют загрузиться сами.
const loadMods = () => import('./screens/Mods')
const loadReview = () => import('./screens/Review')
const loadQr = () => import('qrcode.react')

export function preloadSettingsViews() {
  void Promise.allSettled([loadMods(), loadReview(), loadQr()])
}

function unavailable() {
  return <p className="management-state" role="alert">Не удалось открыть страницу. Обновите приложение.</p>
}

export const ModsView = lazy(() => loadMods().then(({ ModsView }) => ({ default: ModsView }), () => ({ default: unavailable })))
export const CardReviewView = lazy(() => loadReview().then(({ CardReviewView }) => ({ default: CardReviewView }), () => ({ default: unavailable })))
type QrProps = { value: string; size: number }
const Qr = lazy<React.ComponentType<QrProps>>(() => loadQr().then(({ QRCodeSVG }) => ({ default: QRCodeSVG }), () => ({
  default: () => <span role="alert">QR-код недоступен</span>,
})))

export function LinkQr({ value, size }: QrProps) {
  return <div className="qr">
    <Suspense fallback={<svg width={size} height={size} aria-hidden="true"/>}>
      <Qr value={value} size={size}/>
    </Suspense>
  </div>
}

// Заголовок, фокус и «Закрыть» работают и во время загрузки страницы.
export function PageOverlay({ kind, onClose, children }: { kind: 'mods' | 'review'; onClose: () => void; children: React.ReactNode }) {
  const dialogRef = useDialog(onClose)
  const title = `${kind}-overlay-title`
  return <div ref={dialogRef as React.Ref<HTMLDivElement>} className={kind === 'mods' ? 'review-overlay mods-overlay' : 'review-overlay'} role="dialog" aria-modal="true" aria-labelledby={title}>
    <header className="review-overlay-head"><button type="button" className="icon-button" data-dialog-initial-focus onClick={onClose} aria-label="Закрыть">×</button><h2 id={title}>{kind === 'mods' ? 'Моды' : 'Операции с карты'}</h2><span/></header>
    <Suspense fallback={<p className="management-state" role="status">Загружаем…</p>}>{children}</Suspense>
  </div>
}
