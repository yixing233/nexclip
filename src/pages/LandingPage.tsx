import React from 'react'
import {
  IconDeviceDesktop as Monitor, IconDeviceMobile as Smartphone, IconWorld as Globe,
  IconDownload as Download, IconArrowRight as ArrowRight, IconSun as Sun, IconMoon as Moon,
  IconCheck as Check, IconBolt as Zap, IconPhoto as ImageIcon, IconKey as KeyRound,
  IconExternalLink as ExternalLink, IconLogin as LogIn,
  IconCommand as Command, IconCopy as Copy, IconChevronDown as ChevronDown,
} from '@tabler/icons-react'
import { defaultReleaseInfo, repository } from '../releaseInfo.ts'

const features = [
  { icon: Zap, color: '#38bdf8', title: '跨端双向即时同步',
    description: '只要在一个设备上复制内容，其他已配对的设备便可在毫秒级自动接收。无需借助第三方聊天软件建立“文件传输助手”，保持剪贴板自然流动。' },
  { icon: ImageIcon, color: '#10b981', title: '支持长文本、代码与高清图片',
    description: '无论是日常文本、格式复杂的代码段，还是通过系统快捷键截取的高清图片，均支持原画质无损分发，移动端和桌面端即拷即贴。' },
  { icon: Command, color: '#6366f1', title: '快捷键随时唤醒与回车回填',
    description: '桌面端支持全局快捷键唤醒极简磨砂浮窗，快速搜索历史记录，按回车直接自动回填至当前活动输入框，失焦自动隐匿，专注沉浸工作。' },
  { icon: KeyRound, color: '#ec4899', title: '6 位配对码，私密安全',
    description: '无需绑定手机号或复杂的账户注册。设备间通过 6 位配对码即可建立端到端授权信道，数据掌握在自己手中，告别隐私泄露担忧。' },
]

function Client({ platform }: { platform: 'windows' | 'android' }) {
  const windows = platform === 'windows'
  const release = defaultReleaseInfo[platform]
  const name = windows ? 'Windows' : 'Android'
  const Device = windows ? Monitor : Smartphone
  return (
    <article data-platform={platform}>
      <div className="client-info">
        <div className="device-icon"><Device size={22} /></div>
        <div>
          <h3>{name} 客户端</h3>
          <small>{windows ? 'Windows 10 / 11 · x64' : 'Android 12 及以上'}</small>
        </div>
        <span className="version">{release.version}</span>
      </div>
      <p>{windows
        ? '基于 Tauri 的 Windows 客户端，支持剪贴板历史、跨设备同步、文件互传、截图和智能检索。'
        : 'Miuix UI 组件规范，支持 HyperOS 灵动超级岛、提供Xposed/Shizuku双方案实现后台监听, 支持验证码/链接等智能直达功能。'}</p>
      <div className="downloads">
        <a className="primary download" href={release.serverUrl} target="_blank" rel="noreferrer">
          <Download size={16} />下载 {name} 版 <span>({release.size})</span>
        </a>
        <details name="download">
          <summary className="primary" aria-label={name + ' 更多下载渠道'} title="更多下载渠道"><ChevronDown size={16} /></summary>
          <div className="download-menu">
            <a className="github" href={release.githubUrl} target="_blank" rel="noreferrer"><ExternalLink size={14} />从 GitHub 下载</a>
            <a className="mirror" href={release.mirrorUrl} download={release.filename}>
              <Zap size={15} />使用备用节点下载
              <small>{release.filename} · {release.size}</small>
            </a>
            <a className="release" href={release.releaseUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={14} />查看 GitHub Releases 发布页面
            </a>
            <button type="button" data-hash={release.sha256}><Copy size={14} />复制 SHA256 校验码</button>
          </div>
        </details>
      </div>
    </article>
  )
}

// Build-time markup also works as the SPA fallback on hosts without a dedicated home route.
export default function LandingPage() {
  return (
    <div className="landing" id="top">
      <header>
        <a href="#top" className="brand"><img src="/logo.png" alt="" width={32} height={32} />NexClip</a>
        <nav><a href="#features">核心功能</a><a href="#clients">支持平台</a></nav>
        <div className="actions">
          <a href={repository} target="_blank" rel="noreferrer" aria-label="GitHub" title="前往 GitHub 开源仓库">
            <svg height="16" width="16" viewBox="0 0 16 16" fill="currentColor">
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"></path>
            </svg>
            <span>GitHub</span>
          </a>
          <button type="button" className="theme-toggle" aria-label="切换明暗模式" title="切换明暗模式" aria-pressed="false">
            <Moon size={16} /><Sun size={16} />
          </button>
          <a className="primary" href="/index"><LogIn size={15} />进入控制台</a>
        </div>
      </header>

      <main>
        <section className="hero">
          <div className="hero-icon"><img src="/logo.png" width={54} height={54} alt="NexClip Logo" /></div>
          <h1>跨平台剪贴板秒级同步系统</h1>
          <p>在 Windows、Android 与 Web 之间无缝流转文本、代码与高清图片。<br />
            告别微信文件传输助手，按下快捷键随叫随到，让剪贴板回归纯粹效率。</p>
          <div className="hero-actions">
            <a className="primary" href="/index">进入 Web 控制台<ArrowRight size={16} /></a>
            <a href="#clients"><Download size={16} />下载多端客户端</a>
          </div>
          <div className="highlights">
            {['纯文本 / 代码 / 图片', '6 位配对码授权', '全局热键与回车回填', '开源免费无广告'].map(label =>
              <span key={label}><Check size={16} color="#10b981" />{label}</span>)}
          </div>
        </section>
        <section id="features">
          <h2>核心功能一览</h2>
          <p>解决日常工作与多设备协同中的复制粘贴痛点</p>
          <div className="cards">
            {features.map(({ title, description, icon: Icon, color }) => (
              <article key={title}>
                <div className="feature-icon" style={{ color, background: color + '1f' }}><Icon size={22} /></div>
                <h3>{title}</h3>
                <p>{description}</p>
              </article>
            ))}
          </div>
        </section>
        <section id="clients">
          <h2>支持的操作系统与平台</h2>
          <p>选择适合你设备的版本，快速开始使用</p>
          <div className="cards">
            <Client platform="windows" />
            <Client platform="android" />
            <article>
              <div className="client-info">
                <div className="device-icon"><Globe size={22} /></div>
                <div><h3>Web 在线控制台</h3><small>现代浏览器免安装</small></div>
              </div>
              <p>无需安装客户端软件，在任意电脑或平板浏览器中即可实时查看剪贴板历史流、图片预览与在线设备管理。</p>
              <a className="primary" href="/index"><LogIn size={16} />进入 Web 控制台</a>
            </article>
          </div>
        </section>
      </main>
      <footer>
        <div><img src="/logo.png" alt="" width={22} height={22} />NexClip</div>
        <div>
          <a href={repository} target="_blank" rel="noreferrer"><ExternalLink size={13} />GitHub 源码仓库</a> ·
          <a href="/index">用户控制台</a>
        </div>
        NexClip · Next-Generation Cross-Platform Clipboard Sync System · GPL-3.0 Licensed
      </footer>
      <div role="status" aria-live="polite" />
    </div>
  )
}
