import { lazy, Suspense, useEffect, useState } from 'react'
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom'
import { message, theme as antdTheme, ConfigProvider, Grid, Spin } from 'antd'
import LoginPage from './pages/LoginPage'
import { loadUser } from './routes'
import type { HubEvents } from './hub'
import { getThemeMode, logout as apiLogout, deviceId, getRole, type FileItem } from './api'
import { addIncoming } from './chatStore'

const UserPage = lazy(loadUser)
const LandingFallback = lazy(() => import('./pages/LandingFallback'))

/** 两套主题的语义色板:所有自定义颜色统一从这里取,保证明暗模式协调一致 */
const LIGHT = {
  layout: '#F3F4F6',
  surface: '#FFFFFF',
  surfaceGlass: 'rgba(255, 255, 255, 0.72)',
  elevated: '#FFFFFF',
  border: '#E5E7EB',
  borderMuted: '#F3F4F6',
  primary: '#2563EB',
  success: '#10B981',
  danger: '#EF4444',
  text: '#1F2937',
  textSecondary: '#4B5563',
  textTertiary: '#9CA3AF',
  menuHover: '#F3F4F6',
  menuSelected: '#EFF6FF',
  menuSelectedText: '#2563EB',
  serviceBg: '#F0FDF4',
  serviceBorder: '#BBF7D0',
  serviceText: '#15803D',
  avatarBg: '#E5E7EB',
  avatarText: '#4B5563',
}
// GitHub Primer Dark 官方配色(https://primer.style/foundations/color · github-vscode-theme 同款)
const DARK = {
  layout: '#0D1117',        // bgColor-canvas-default:页面底色
  surface: '#161B22',       // bgColor-canvas-subtle:侧栏/顶栏/卡片同面
  surfaceGlass: 'rgba(22, 27, 34, 0.72)',
  elevated: '#1C2128',      // bgColor-canvas-overlay:下拉/弹层
  border: '#30363D',        // borderColor-default
  borderMuted: '#21262D',   // borderColor-muted
  text: '#E6EDF3',          // fgColor-default
  textSecondary: '#8B949E', // fgColor-muted
  textTertiary: '#6E7681',  // fgColor-subtle
  primary: '#4493F8',       // accent
  success: '#3FB950',       // success
  danger: '#F85149',        // danger
  menuHover: '#21262D',
  menuSelected: 'rgba(68, 147, 248, 0.18)',
  menuSelectedText: '#F0F6FC',
  serviceBg: 'rgba(63, 185, 80, 0.12)',
  serviceBorder: 'rgba(63, 185, 80, 0.40)',
  serviceText: '#3FB950',
  avatarBg: '#21262D',
  avatarText: '#C9D1D9',
}

export default function App() {
  const appScreens = Grid.useBreakpoint()
  const [authed, setAuthed] = useState<boolean>(() => !!localStorage.getItem('clipsync_token') && !!getRole())
  const role = getRole()
  const [refreshTick, setRefreshTick] = useState(0)
  const [themeMode, setThemeModeState] = useState<'light' | 'dark' | 'system'>(getThemeMode())
  // 用户端即时互传:本次会话收到的文件(内存态,排除本机回声)
  const [receivedFiles, setReceivedFiles] = useState<FileItem[]>([])
  // 确认制传输:发给我的请求 / 本端发起的响应事件 / 已删除的文件
  const [requestedFiles, setRequestedFiles] = useState<FileItem[]>([])
  const [respondedEvents, setRespondedEvents] = useState<{ fileId: string; action: 'accepted' | 'rejected' }[]>([])
  const [deletedFileIds, setDeletedFileIds] = useState<string[]>([])

  // 令牌失效(被吊销/过期):强制回到登录页
  useEffect(() => {
    const onUnauthorized = () => {
      setAuthed(false)
      message.warning('登录已失效,请重新登录')
    }
    window.addEventListener('clipsync:unauthorized', onUnauthorized)
    return () => window.removeEventListener('clipsync:unauthorized', onUnauthorized)
  }, [])

  // 只有用户网页作为设备接收剪贴板和文件事件。
  useEffect(() => {
    if (!authed || role !== 'user') return
    const events: HubEvents = {
      onClipboardUpdated: (entry) => {
        const e = entry as { text?: string; deviceName?: string; deviceId?: string } | null
        if (e?.deviceId && e.deviceId === deviceId()) {
          setRefreshTick(t => t + 1)
          return
        }
        addIncoming(e?.deviceName || '其他设备', e?.text || '[收到新剪贴板]')
        message.info('收到新剪贴板推送')
        setRefreshTick(t => t + 1)
      },
      onClipboardCleared: () => {
        message.info('剪贴板历史已清空')
        setRefreshTick(t => t + 1)
      },
      onDevicesChanged: () => {
        setRefreshTick(t => t + 1)
      },
      onFileTransferred: (file) => {
        const f = file as FileItem | null
        if (!f?.fileId) {
          message.info('收到新文件')
          return
        }
        if (f.deviceId && f.deviceId === deviceId()) return // 本机上传回声,不算接收
        message.info('收到新文件: ' + f.fileName + (f.deviceName ? '（来自 ' + f.deviceName + '）' : ''))
        setReceivedFiles(arr => [...arr.slice(-19), f]) // 会话内存态,最多留 20 条
      },
      onFileDeleted: (fileId) => {
        setDeletedFileIds(arr => [...arr.slice(-29), fileId])
      },
      onFileTransferRequested: (file) => {
        const f = file as FileItem | null
        if (!f?.fileId) return
        if (f.deviceId && f.deviceId === deviceId()) return // 本机发起,不是给我的请求
        message.info(f.deviceName + ' 请求发送文件: ' + f.fileName)
        setRequestedFiles(arr => [...arr.slice(-9), f])
      },
      onFileTransferResponded: (resp) => {
        setRespondedEvents(arr => [...arr.slice(-29), resp])
      },
    }
    let active = true
    let disconnect: (() => void) | undefined
    void import('./hub').then(hub => {
      if (!active) return
      hub.connectHub(events)
      disconnect = hub.disconnectHub
    }).catch(error => console.warn('实时连接初始化失败', error))
    return () => {
      active = false
      disconnect?.()
    }
  }, [authed, role])

  const logout = () => {
    apiLogout()
    setAuthed(false)
  }

  const isDark = themeMode === 'dark' || (themeMode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const c = isDark ? DARK : LIGHT

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light')
  }, [isDark])

  return (
    <ConfigProvider
      theme={{
        algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          colorPrimary: isDark ? c.primary : '#2563EB',
          colorSuccess: isDark ? c.success : '#10B981',
          colorError: isDark ? c.danger : '#EF4444',
          colorBgLayout: c.layout,
          colorText: c.text,
          colorTextSecondary: c.textSecondary,
          colorTextTertiary: c.textTertiary,
          ...(isDark ? {
            colorBgContainer: c.surface,
            colorBgElevated: c.elevated,
            colorBgSpotlight: c.elevated,
            colorBorder: c.border,
            colorBorderSecondary: c.borderMuted,
          } : {}),
          borderRadius: 10,
          fontSize: 14,
        },
        components: {
          Layout: {
            siderBg: c.surface,
            headerBg: c.surface,
            bodyBg: c.layout,
          },
          Menu: isDark ? {
            darkItemBg: c.surface,
            darkItemColor: c.textSecondary,
            darkItemHoverBg: c.menuHover,
            darkItemHoverColor: c.text,
            darkItemSelectedBg: c.menuSelected,
            darkItemSelectedColor: c.menuSelectedText,
            darkGroupTitleColor: c.textTertiary,
            darkSubMenuItemBg: c.surface,
          } : {
            itemHoverBg: c.menuHover,
            itemSelectedBg: c.menuSelected,
            itemSelectedColor: c.menuSelectedText,
          },
        },
      }}
    >
      <BrowserRouter>
        <Routes>
          {/* 产品官网首页 */}
          <Route path="/" element={
            <Suspense fallback={<Spin fullscreen />}><LandingFallback /></Suspense>
          } />
          {/* 用户端:/index(已登录=用户页;未登录跳 /index/login,保留查询串让扫码自动配对生效) */}
          <Route path="/index" element={
            !authed ? (
              <Navigate to={'/index/login' + window.location.search} replace />
            ) : (
              <div style={{ minHeight: '100vh', background: isDark ? '#0D1117' : '#F3F4F6', padding: appScreens.md === false ? 12 : 24 }}>
                <Suspense fallback={<Spin fullscreen />}>
                  <UserPage
                    refreshTick={refreshTick}
                    receivedFiles={receivedFiles}
                    requestedFiles={requestedFiles}
                    respondedEvents={respondedEvents}
                    deletedFileIds={deletedFileIds}
                    onLogout={logout}
                  />
                </Suspense>
              </div>
            )
          } />
          {/* 用户端登录页 */}
          <Route path="/index/login" element={
            !authed ? (
              <LoginPage mode="user" onLogin={() => setAuthed(true)} />
            ) : (
              <Navigate to="/index" replace />
            )
          } />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </ConfigProvider>
  )
}
