import React from 'react'
import {
  IconArrowRight, IconCopy, IconCloudUpload, IconEye, IconEyeOff, IconHistory,
  IconShieldCheck, IconWorld,
} from '@tabler/icons-react'

// Rendered into inert templates at build time. No credentials or device data in the HTML.
export default function LoginTemplate({ mode }: { mode: 'user' }) {
  const features = [
    [IconCopy, '多端剪贴板实时同步', '手机 / 电脑复制，全端即时可达'],
    [IconCloudUpload, '文件互传即传即达', '选目标设备，进度可见秒级送达'],
    [IconHistory, '历史记录随时回溯', '文本 / 代码 / 图片，分类检索'],
  ] as const
  const secret = <div>
    <label htmlFor="clipsync-login-password">服务器授权码</label>
    <div className="entry-field">
      <input type="password" id="clipsync-login-password"
        autoComplete="off" placeholder="自建服务器接入码或官方授权码" />
      <button type="button" className="entry-eye" aria-label="显示或隐藏输入内容" aria-pressed="false">
        <IconEyeOff size={16} /><IconEye size={16} />
      </button>
    </div>
  </div>

  return <main id="clipsync-login-page" className="entry-page">
    <div className="entry-panel">
      <header><img src="/logo.png" loading="lazy" alt="" width="46" height="46" />
        <div><strong>NexClip</strong><span>多端剪贴板实时协同</span></div>
      </header>
      <aside>
        {features.map(([Icon, title, description]) => <div key={title}>
          <Icon size={28} /><div><b>{title}</b><small>{description}</small></div>
        </div>)}
        <ol><li>填写服务器接入码</li><li>加入已有组时填写配对码</li><li>连接成功后开始同步</li></ol>
      </aside>
      <form id="clipsync-login-card" method="post" className={'entry-form entry-' + mode}>
        {secret}
          <fieldset className="entry-code-group">
            <legend className="entry-code-label">
              <span className="entry-code-label-inner">6 位配对码（可选）<small>10 分钟有效</small></span>
            </legend>
            <div className="entry-code">
              {Array.from({length: 6}, (_, i) => <input key={i} inputMode="numeric" maxLength={6}
                aria-label={'配对码第 ' + (i + 1) + ' 位'} autoComplete={i ? 'off' : 'one-time-code'} />)}
            </div>
          </fieldset>
          <div><label htmlFor="entry-device">本设备名称（选填）</label>
            <div className="entry-field"><input id="entry-device" maxLength={32} placeholder="设备名称" /></div>
          </div>
        <button type="submit" disabled>
          <IconArrowRight size={16} />立即连接并登录
        </button>
        <div role="alert" hidden />
        <small>单独授权创建新组。加入已有组请同时填写组内设备生成的配对码。</small>
      </form>
      <footer><a href="/"><IconWorld size={13} />返回官网</a><span><IconShieldCheck size={13} />
        仅用户组内可见</span></footer>
    </div>
  </main>
}
