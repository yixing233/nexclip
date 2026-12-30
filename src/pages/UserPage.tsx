import AuthorizedImage from '../components/AuthorizedImage'
import { useEffect, useState, useRef } from 'react'
import {
  Card, Typography, Space, Button, Input, Table, Tag, Badge, message, Popconfirm,
  Empty, Row, Col, Skeleton, Tabs, Upload, Tooltip, Dropdown, Modal, QRCode, Segmented, Drawer, Select,
} from 'antd'
import {
  IconHome as Home,
  IconClock as Clock,
  IconSettings as Settings,
  IconKey as KeyRound,
  IconRefresh as RefreshCw,
  IconCheck as Check,
  IconX as X,
  IconLogout as LogOut,
  IconPencil as Pencil,
  IconCopy as Copy,
  IconDeviceDesktop as Monitor,
  IconTrash as Trash2,
  IconSearch as Search,
  IconBrandTelegram as Send,
  IconPhoto as ImageIcon,
  IconCode as Code2,
  IconWorld as Globe,
  IconExternalLink as ExternalLink,
  IconDeviceMobile as Smartphone,
  IconDeviceLaptop as Laptop,
  IconCloudUpload as UploadCloud,
  IconCloudUpload as Cloud,
  IconChevronRight as ChevronRight,
  IconFilter as Filter,
  IconShieldCheck as ShieldCheck,
  IconQrcode as QrIcon,
  IconAlertTriangle as AlertTriangle,
  IconFileText as FileText,
  IconDeviceSdCard as HardDrive,
} from '@tabler/icons-react'
import type { ColumnsType } from 'antd/es/table'
import dayjs from 'dayjs'
import relativeTime from 'dayjs/plugin/relativeTime'
import Grid from 'antd/es/grid'
import { Bubble, Sender } from '@ant-design/x'
import {
  addOutgoing, clearChatMsgs, getChatMsgs, subscribeChatMsgs, type ChatMsg,
} from '../chatStore'
import FileTransferPanel from './FileTransferPanel'
import {
  getUserId, createPairingCode, revokePairingCode,
  getDevices, removeDevice, getUser, renameUser, getActivities, deviceId,
  getHistory, deleteEntry, clearHistory, pushImage, sendToDevices, getCurrentClipboard,
  fetchImage, type DeviceInfo, type ActivityLog, type ClipboardEntry, type FileItem,
} from '../api'

dayjs.extend(relativeTime)
const { Text, Title, Paragraph } = Typography
const { TextArea } = Input

export default function UserPage({ refreshTick, receivedFiles, requestedFiles, respondedEvents, deletedFileIds, onLogout }: {
  refreshTick: number
  receivedFiles: FileItem[]
  requestedFiles: FileItem[]
  respondedEvents: { fileId: string; action: 'accepted' | 'rejected' }[]
  deletedFileIds: string[]
  onLogout: () => void
}) {
  const uid = getUserId() ?? ''
  const screens = Grid.useBreakpoint()
  const isMobile = screens.md === false
  const [activeTab, setActiveTab] = useState<'home' | 'records' | 'files' | 'settings'>('home')

  // 用户与设备数据
  const [userName, setUserName] = useState('')
  const [editingName, setEditingName] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [devices, setDevices] = useState<DeviceInfo[]>([])
  const [activities, setActivities] = useState<ActivityLog[]>([])

  // 配对码 (方案 1 扫码直连 + 方案 2 纯 6 位数字单向即入)
  const [pairing, setPairing] = useState<{ code: string; expiresAt: number; qrPayload?: string } | null>(null)
  const [pairLoading, setPairLoading] = useState(false)
  const [nowTs, setNowTs] = useState(Date.now())
  const prevDevCountRef = useRef(0)

  // 当前最新剪贴板
  const [currentClip, setCurrentClip] = useState<ClipboardEntry | null>(null)
  const [chatText, setChatText] = useState('')
  const [chatSending, setChatSending] = useState(false)
  const [chatTargets, setChatTargets] = useState<string[]>([])
  const [chatMsgs, setChatMsgs] = useState<ChatMsg[]>(getChatMsgs())
  // 待发送图片附件(选图后先入队,随消息一起发送;可见胶囊可单个移除)
  const [chatImages, setChatImages] = useState<File[]>([])
  useEffect(() => subscribeChatMsgs(() => setChatMsgs(getChatMsgs())), [])
  // 移动端快速推送:悬浮按钮 + 底部抽屉
  const [pushOpen, setPushOpen] = useState(false)


  // 历史记录列表
  const [historyItems, setHistoryItems] = useState<ClipboardEntry[]>([])
  const [historyTotal, setHistoryTotal] = useState(0)
  const [historyLoading, setHistoryLoading] = useState(true)
  const [historyFilter, setHistoryFilter] = useState<'all' | 'text' | 'code' | 'image' | 'link'>('all')
  const [searchQuery, setSearchQuery] = useState('')

  // 加载全量数据
  const loadAll = () => {
    if (uid) {
      getUser(uid)
        .then((u) => {
          if (u?.name) {
            setUserName(u.name)
            setNameInput(u.name)
          }
        })
        .catch((e) => console.warn('用户信息加载失败:', e))

      getActivities(15).then((a) => setActivities(a || [])).catch(() => {})
    }

    getDevices()
      .then((list) => setDevices((list || []).filter((d) => d.userId === uid)))
      .catch((e) => console.warn('设备列表加载失败:', e))

    getCurrentClipboard()
      .then((clip) => setCurrentClip(clip))
      .catch(() => {})

    loadHistory()
  }

  // 加载历史记录
  const loadHistory = (query = searchQuery) => {
    setHistoryLoading(true)
    getHistory(0, 50, uid, query)
      .then((page) => {
        setHistoryItems(page.items || [])
        setHistoryTotal(page.total || 0)
      })
      .catch((e) => console.warn('历史记录加载失败:', e))
      .finally(() => {
        setHistoryLoading(false)
      })
  }

  useEffect(() => {
    loadAll()
  }, [refreshTick, uid]) // eslint-disable-line

  // 配对倒计时
  useEffect(() => {
    if (!pairing) return
    const t = setInterval(() => setNowTs(Date.now()), 1000)
    return () => clearInterval(t)
  }, [pairing])

  const remaining = pairing ? Math.max(0, Math.floor((pairing.expiresAt - nowTs) / 1000)) : 0
  const countdown =
    String(Math.floor(remaining / 60)).padStart(2, '0') +
    ':' +
    String(remaining % 60).padStart(2, '0')

  // 关闭配对弹窗: 立即作废配对码(与安卓端一致,关闭即失效)
  const closePairingModal = () => {
    if (pairing) {
      revokePairingCode(pairing.code).catch(() => {})
      setPairing(null)
    }
  }

  // 组件卸载时作废未使用的配对码
  useEffect(() => {
    return () => {
      if (pairing) revokePairingCode(pairing.code).catch(() => {})
    }
  }, [pairing])

  // 监听新设备加入: 弹窗开启期间一旦检测到新设备连入, 自动提示成功并平滑关闭弹窗
  useEffect(() => {
    if (pairing && devices.length > prevDevCountRef.current && prevDevCountRef.current > 0) {
      message.success('新设备已成功扫码/验证接入！')
      setPairing(null)
    }
    prevDevCountRef.current = devices.length
  }, [devices, pairing])

  // 生成 6 位纯数字配对码与扫码直连 URL
  const genCode = async () => {
    setPairLoading(true)
    try {
      if (pairing) revokePairingCode(pairing.code).catch(() => {})
      const r = await createPairingCode()
      prevDevCountRef.current = devices.length
      setPairing({
        code: r.code,
        expiresAt: Date.parse(r.expiresAt),
        qrPayload: r.qrPayload || `${window.location.origin}/index?pairCode=${r.code}`,
      })
      setNowTs(Date.now())
    } catch (e) {
      message.error('生成失败:' + (e as Error).message)
    } finally {
      setPairLoading(false)
    }
  }

  // 修改用户ID
  const doRename = async () => {
    const name = nameInput.trim()
    if (!name || name === userName) {
      setEditingName(false)
      return
    }
    try {
      await renameUser(uid, name)
      message.success('用户ID已修改')
      setUserName(name)
      setEditingName(false)
    } catch (e) {
      message.error((e as Error).message)
    }
  }



  // 移除设备
  const removeDev = async (id: string, name: string) => {
    try {
      await removeDevice(id)
      message.success('已移除「' + name + '」')
      loadAll()
    } catch (e) {
      message.error('移除失败:' + (e as Error).message)
    }
  }

  // 聊天目标默认全选在线设备(可改选/清空)
  const onlineDevices = devices.filter(d => d.online)
  useEffect(() => {
    if (onlineDevices.length > 0) {
      setChatTargets(prev => (prev.length === 0 ? onlineDevices.map(d => d.id) : prev))
    }
  }, [onlineDevices.length]) // eslint-disable-line

  /** 聊天发送:文本按所选设备定向(空=全员广播);图片随消息一起推送(服务端仅支持全员广播) */
  const handleChatSend = async (msg: string) => {
    const text = msg.trim()
    if (!text && chatImages.length === 0) { message.warning('请输入内容或添加图片'); return }
    const targets = chatTargets.length > 0 ? chatTargets : onlineDevices.map(d => d.id)
    if (text && targets.length === 0) { message.warning('没有在线设备可推送'); return }
    setChatSending(true)
    try {
      if (text) {
        await sendToDevices(text, targets)
        addOutgoing(text, targets)
      }
      for (const f of chatImages) {
        await pushImage(f, deviceId(), 'Web 控制台')
      }
      if (chatImages.length > 0) {
        addOutgoing('[图片] ' + chatImages.map(f => f.name || '图片').join('、'), devices.map(d => d.id))
        if (text) message.info('图片已同步至所有在线设备')
      }
      setChatText('')
      setChatImages([])
      loadAll()
    } catch (e) {
      message.error('发送失败:' + (e as Error).message)
    } finally {
      setChatSending(false)
    }
  }

  /** 选图先入待发送队列(不立即上传),发送时随消息一起推送 */
  const addChatImage = (file: File) => {
    setChatImages(arr => [...arr, file])
  }

  // 清空历史
  const handleClearHistory = async () => {
    try {
      await clearHistory()
      message.success('已清空剪贴板历史')
      loadHistory()
    } catch (e) {
      message.error('清空失败:' + (e as Error).message)
    }
  }


  // 删除单条历史
  const handleDeleteEntry = async (id: number) => {
    try {
      await deleteEntry(id)
      message.success('已删除记录')
      loadHistory()
    } catch (e) {
      message.error('删除失败:' + (e as Error).message)
    }
  }


  // 复制内容到剪贴板(深度适配:图片真实位图写入 + 文本写入)
  const handleCopyEntry = async (item?: ClipboardEntry | null) => {
    if (!item) return
    if (item.type === 'Image' && item.imageRef) {
      const hide = message.loading('正在复制图片到剪贴板...', 0)
      try {
        const blob = await fetchImage(item.imageRef)
        let pngBlob = blob
        if (!blob.type.includes('png')) {
          const img = document.createElement('img')
          img.src = URL.createObjectURL(blob)
          try { await img.decode() } finally { URL.revokeObjectURL(img.src) }
          const canvas = document.createElement('canvas')
          canvas.width = img.naturalWidth || img.width
          canvas.height = img.naturalHeight || img.height
          const ctx = canvas.getContext('2d')
          ctx?.drawImage(img, 0, 0)
          pngBlob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/png'))
        }
        await navigator.clipboard.write([
          new ClipboardItem({ 'image/png': pngBlob }),
        ])
        hide()
        message.success('图片已成功复制到系统剪贴板！')
      } catch (err) {
        hide()
        message.error('复制失败，请右键图片复制或另存为')
      }
      return
    }

    if (item.text) {
      navigator.clipboard.writeText(item.text)
      message.success('已复制到系统剪贴板！')
    }
  }

  const handleCopy = (text?: string | null) => {
    if (!text) return
    navigator.clipboard.writeText(text)
    message.success('已复制到系统剪贴板！')
  }


  // 识别文本类型
  const detectType = (item: ClipboardEntry) => {
    if (item.type === 'Image' || item.imageRef) return 'image'
    const str = item.text || ''
    if (str.startsWith('http://') || str.startsWith('https://')) return 'link'
    if (
      str.includes('const ') ||
      str.includes('function ') ||
      str.includes('import ') ||
      str.includes('def ') ||
      str.includes('class ') ||
      str.includes('npm ') ||
      str.includes('{') && str.includes('}')
    ) {
      return 'code'
    }
    return 'text'
  }

  // 过滤后的记录
  const filteredHistory = historyItems.filter((item) => {
    const t = detectType(item)
    if (historyFilter === 'all') return true
    return t === historyFilter
  })


  // 设备表格列定义
  const devCols: ColumnsType<DeviceInfo> = [
    {
      title: '设备',
      dataIndex: 'name',
      render: (v: string, r) => (
        <Space>
          {r.platform?.toLowerCase().includes('android') ? (
            <Smartphone size={16} color="#3DDC84" />
          ) : r.platform?.toLowerCase().includes('win') ? (
            <Laptop size={16} color="#00A4EF" />
          ) : (
            <Monitor size={16} color="#2563EB" />
          )}
          <Text strong>{v}</Text>
          {r.online ? <Badge status="success" text={<Text style={{ fontSize: 11, color: '#10B981' }}>在线</Text>} /> : null}
        </Space>
      ),
    },
    { title: '平台', dataIndex: 'platform', width: 110, render: (v: string) => <Tag>{v || 'Unknown'}</Tag> },
    { title: 'IP 地址', dataIndex: 'ip', width: 140, render: (v?: string | null) => <Text type="secondary" style={{ fontSize: 12 }}>{v ?? '-'}</Text> },
    { title: '最后活跃', dataIndex: 'lastSeenAt', width: 120, render: (v: string) => <Text type="secondary" style={{ fontSize: 12 }}>{dayjs(v).fromNow()}</Text> },
    {
      title: '操作',
      key: 'action',
      width: 80,
      render: (_, r) => (
        <Popconfirm
          title={'确定移除设备「' + r.name + '」?'}
          okText="移除"
          okButtonProps={{ danger: true }}
          onConfirm={() => removeDev(r.id, r.name)}
        >
          <Button type="text" size="small" danger icon={<Trash2 size={14} />} aria-label={`移除设备 ${r.name}`} />
        </Popconfirm>
      ),
    },
  ]


  /** 聊天流(旧消息在上,新消息在下) */
  /** 目标设备选择(放在聊天面板顶栏) */
  const targetPicker = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <Select
        mode="multiple"
        allowClear
        size="small"
        aria-label="目标设备"
        value={chatTargets}
        onChange={setChatTargets}
        placeholder="目标设备"
        style={{ minWidth: 150 }}
        maxTagCount="responsive"
        options={devices.map(d => ({ value: d.id, label: d.online ? d.name : d.name + '（离线）' }))}
      />
      <a
        onClick={() => setChatTargets(onlineDevices.map(d => d.id))}
        style={{ color: '#2563EB', whiteSpace: 'nowrap', fontSize: 12 }}
      >
        全选在线
      </a>
    </div>
  )

  const chatPanel = (
    <>
      <div style={{ flex: 1, minHeight: 180, display: 'flex', flexDirection: 'column' }}>
        {chatMsgs.length === 0 ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有同步消息,发送后会以聊天气泡呈现在这里" />
          </div>
        ) : (
          <Bubble.List
            autoScroll
            style={{ flex: 1, minHeight: 0 }}
            classNames={{ avatar: 'cs-bubble-avatar' }}
            items={chatMsgs.map(m => ({
              key: m.id,
              role: m.direction === 'out' ? 'user' : 'ai',
              placement: m.direction === 'out' ? 'end' : 'start',
              avatar: (
                <span
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    width: 30, height: 30, borderRadius: '50%',
                    background: m.direction === 'out' ? '#EFF6FF' : '#F3F4F6',
                    color: m.direction === 'out' ? '#2563EB' : '#4B5563',
                  }}
                >
                  {m.direction === 'out' ? <Cloud size={16} /> : <Monitor size={16} />}
                </span>
              ),
              content: m.content,
              footer: (
                <span style={{ fontSize: 11, color: '#9CA3AF', lineHeight: '16px' }}>
                  {m.direction === 'out'
                    ? '→ ' + (m.targets?.map(id => devices.find(d => d.id === id)?.name ?? id).join(' · ') || '全部设备') + ' · ' + dayjs(m.createdAt).fromNow()
                    : '来自 ' + (m.deviceName ?? '其他设备') + ' · ' + dayjs(m.createdAt).fromNow()}
                </span>
              ),
            }))}
          />
        )}
      </div>
      <Sender
        value={chatText}
        onChange={setChatText}
        onSubmit={handleChatSend}
        loading={chatSending}
        placeholder="输入要推送的内容,Enter 发送..."
        autoSize={{ minRows: 1, maxRows: 4 }}
        style={{ marginTop: 'auto', borderRadius: 12 }}
        styles={{ root: { borderRadius: 12 } }}
        header={
          chatImages.length > 0 ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '8px 4px 0' }}>
              {chatImages.map((f, i) => (
                <Tag
                  key={i}
                  closable
                  onClose={() => setChatImages(arr => arr.filter((_, j) => j !== i))}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4, margin: 0, maxWidth: 180 }}
                >
                  <ImageIcon size={12} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name || '图片'}</span>
                </Tag>
              ))}
            </div>
          ) : null
        }
        footer={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Upload
              showUploadList={false}
              accept="image/*"
              multiple
              beforeUpload={(file) => {
                addChatImage(file as File)
                return Upload.LIST_IGNORE
              }}
            >
              <Button icon={<ImageIcon size={14} />} style={{ borderRadius: 8 }}>添加图片</Button>
            </Upload>
          </div>
        }
      />
    </>
  )

  return (
    <div style={{ maxWidth: 1040, margin: '0 auto', paddingTop: isMobile ? 62 : 0, paddingBottom: isMobile ? 84 : 40 }}>
      {/* ==================== 顶部导航 (移动端:固定应用顶栏;桌面:卡片) ==================== */}
      {isMobile ? (
        <header
          style={{
            position: 'fixed', top: 0, left: 0, right: 0, zIndex: 100,
            display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px',
            background: '#FFFFFF', borderBottom: '1px solid rgba(0, 0, 0, 0.08)',
          }}
        >
          <Monitor size={18} color="#2563EB" />
          <span style={{ fontSize: 16, fontWeight: 700 }}>NexClip 控制台</span>
          <Tag color="blue" style={{ borderRadius: 999, margin: 0, fontSize: 11 }}>
            {devices.filter((d) => d.online).length} 在线
          </Tag>
          <div style={{ flex: 1 }} />
          <Tooltip title="刷新数据">
            <Button icon={<RefreshCw size={15} />} onClick={loadAll} shape="circle" aria-label="刷新数据" />
          </Tooltip>
          <Popconfirm title="确定退出当前控制台?" okText="退出" onConfirm={onLogout}>
            <Button icon={<LogOut size={15} />} danger shape="circle" aria-label="退出登录" />
          </Popconfirm>
        </header>
      ) : (
      <Card
        style={{
          borderRadius: 16,
          marginBottom: 16,
          boxShadow: '0 4px 16px rgba(0, 0, 0, 0.04)',
        }}
        styles={{ body: { padding: '14px 20px' } }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12 }}>
          {/* 左侧用户身份 */}
          <Space size={12}>
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: 10,
                background: 'rgba(37, 99, 235, 0.10)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#2563EB',
              }}
            >
              <Monitor size={20} />
            </div>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 16, fontWeight: 700 }}>NexClip 控制台</span>
                <Tag color="blue" style={{ borderRadius: 999, margin: 0, fontSize: 11 }}>
                  {devices.filter((d) => d.online).length} 台设备在线
                </Tag>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}>
                {editingName ? (
                  <label htmlFor="desktop-user-id-input" style={{ display: 'inline-flex', alignItems: 'center' }}>
                    <Text type="secondary" style={{ fontSize: 12 }}>用户ID:</Text>
                  </label>
                ) : (
                  <Text type="secondary" style={{ fontSize: 12 }}>用户ID:</Text>
                )}
                {editingName ? (
                  <Space size={4}>
                    <Input
                      id="desktop-user-id-input"
                      size="small"
                      value={nameInput}
                      onChange={(e) => setNameInput(e.target.value)}
                      maxLength={32}
                      style={{ width: 140, fontFamily: 'Consolas, monospace', fontSize: 12 }}
                      onPressEnter={doRename}
                    />
                    <Button size="small" type="primary" onClick={doRename}>保存</Button>
                    <Button size="small" onClick={() => setEditingName(false)}>取消</Button>
                  </Space>
                ) : (
                  <Space size={4}>
                    <Text strong style={{ fontFamily: 'Consolas, monospace', fontSize: 13 }}>
                      {userName || uid}
                    </Text>
                    <Tooltip title="修改用户ID">
                      <Button type="text" size="small" icon={<Pencil size={12} />} onClick={() => setEditingName(true)} aria-label="修改用户ID" />
                    </Tooltip>
                  </Space>
                )}
              </div>
            </div>
          </Space>

          {/* 中间 Tab 切换胶囊组 (桌面;移动端用底部导航栏) */}
          {!isMobile && (
          <div
            style={{
              display: 'flex',
              gap: 6,
              background: 'rgba(0, 0, 0, 0.04)',
              padding: 4,
              borderRadius: 999,
            }}
          >
            {([
              { key: 'home', icon: <Home size={16} />, label: '总览' },
              { key: 'records', icon: <Clock size={16} />, label: `记录 (${historyTotal})` },
              { key: 'files', icon: <HardDrive size={16} />, label: '文件互传' },
              { key: 'settings', icon: <Settings size={16} />, label: '设置 & 设备' },
            ] as const).map(t => (
              <Tooltip key={t.key} title={t.label}>
                <Button
                  type={activeTab === t.key ? 'primary' : 'text'}
                  shape="round"
                  size="middle"
                  icon={t.icon}
                  onClick={() => setActiveTab(t.key)}
                  style={{ fontWeight: 600, fontSize: 13, height: 34 }}
                >
                  {t.label}
                </Button>
              </Tooltip>
            ))}
          </div>
          )}

          {/* 右侧全局操作 */}
          <Space size={8}>
            <Tooltip title="刷新数据">
              <Button icon={<RefreshCw size={15} />} onClick={loadAll} shape="circle" aria-label="刷新数据" />
            </Tooltip>
            <Popconfirm title="确定退出当前控制台?" okText="退出" onConfirm={onLogout}>
              <Button icon={<LogOut size={15} />} danger shape="circle" aria-label="退出登录" />
            </Popconfirm>
          </Space>
        </div>
      </Card>
      )}

      {/* ==================== 1. 【总览】板块 (Home) ==================== */}
      {activeTab === 'home' && (
        <div>
          <Row gutter={[16, 16]}>
            {/* 当前剪贴板卡片 */}
            <Col xs={24} lg={15}>
              <Card
                title={
                  <Space>
                    <Clock size={16} color="#2563EB" />
                    <span>当前剪贴板</span>
                    {currentClip ? (
                      <Tag color="green" style={{ borderRadius: 999, fontSize: 11, margin: 0 }}>
                        {currentClip.type === 'Image' ? '高清图片' : '文本内容'}
                      </Tag>
                    ) : null}
                  </Space>
                }
                extra={
                  currentClip ? (
                    <Button
                      type="primary"
                      size="small"
                      icon={<Copy size={13} />}
                      onClick={() => handleCopyEntry(currentClip)}
                    >
                      复制
                    </Button>
                  ) : null
                }
                style={{ borderRadius: 16, height: '100%' }}
              >
                {currentClip ? (
                  <div>
                    {currentClip.type === 'Image' && currentClip.imageRef ? (
                      <div style={{ textAlign: 'center', padding: '12px 0' }}>
                        <AuthorizedImage
                          imageRef={currentClip.imageRef}
                          style={{ maxHeight: 220, borderRadius: 10, objectFit: 'contain' }}
                        />
                        <div style={{ fontSize: 12, color: '#9CA3AF', marginTop: 8 }}>
                          来源: {currentClip.deviceName || '远端设备'} · {dayjs(currentClip.createdAt).fromNow()}
                        </div>
                      </div>
                    ) : (
                      <div>
                        <div
                          style={{
                            padding: '14px 16px',
                            background: 'rgba(0, 0, 0, 0.03)',
                            borderRadius: 10,
                            fontFamily: detectType(currentClip) === 'code' ? 'Consolas, monospace' : 'inherit',
                            fontSize: 14,
                            lineHeight: 1.6,
                            maxHeight: 200,
                            overflowY: 'auto',
                            wordBreak: 'break-word',
                            whiteSpace: 'pre-wrap',
                          }}
                        >
                          {currentClip.text}
                        </div>
                        <div style={{ fontSize: 12, color: '#9CA3AF', marginTop: 10, display: 'flex', justifyContent: 'space-between' }}>
                          <span>来源: {currentClip.deviceName || '远端设备'}</span>
                          <span>{dayjs(currentClip.createdAt).fromNow()}</span>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无活动剪贴板内容" />
                )}
              </Card>
            </Col>

            {/* 快速推送发送栏 (移动端由悬浮按钮 + 底部抽屉替代) */}
            {!isMobile && (
              <Col xs={24} lg={9}>
                <Card
                  title={
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <Send size={16} color="#2563EB" />
                      <span>快速同步</span>
                    </div>
                  }
                  extra={targetPicker}
                  style={{ borderRadius: 16, height: '100%', display: 'flex', flexDirection: 'column' }}
                  styles={{ body: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } }}
                >
                  {chatPanel}
                </Card>
              </Col>
            )}
          </Row>

          {/* 下方最近记录与设备状态概览 */}
          <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
            {/* 最近同步历史 */}
            <Col xs={24} lg={15}>
              <Card
                title={
                  <Space>
                    <Clock size={16} color="#2563EB" />
                    <span>最近剪贴板流</span>
                  </Space>
                }
                extra={
                  <Button type="link" size="small" onClick={() => setActiveTab('records')}>
                    查看全部记录 <ChevronRight size={14} />
                  </Button>
                }
                style={{ borderRadius: 16 }}
              >
                {historyLoading && !historyItems.length ? (
                  <Skeleton active paragraph={{ rows: 3 }} />
                ) : !historyItems.length ? (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无历史记录" />
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {historyItems.slice(0, 5).map((item) => {
                      const type = detectType(item)
                      return (
                        <div
                          key={item.id}
                          style={{
                            padding: '10px 14px',
                            background: 'rgba(0, 0, 0, 0.02)',
                            borderRadius: 10,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 12,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                            {type === 'image' ? (
                              <AuthorizedImage
                                imageRef={item.imageRef}
                                width={36}
                                height={36}
                                style={{ borderRadius: 6, objectFit: 'cover' }}
                              />
                            ) : type === 'code' ? (
                              <Code2 size={18} color="#38BDF8" />
                            ) : type === 'link' ? (
                              <Globe size={18} color="#6366F1" />
                            ) : (
                              <Monitor size={18} color="#2563EB" />
                            )}
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div
                                style={{
                                  fontSize: 13,
                                  fontWeight: 500,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  fontFamily: type === 'code' ? 'Consolas, monospace' : 'inherit',
                                }}
                              >
                                {item.type === 'Image' ? '高清图片快照' : item.text}
                              </div>
                              <div style={{ fontSize: 11, color: '#9CA3AF' }}>
                                {item.deviceName || '远端设备'} · {dayjs(item.createdAt).fromNow()}
                              </div>
                            </div>
                          </div>
                          <Button
                            type="text"
                            size="small"
                            icon={<Copy size={14} />}
                            aria-label={item.type === 'Image' ? `复制来自 ${item.deviceName || '远端设备'} 的图片` : `复制来自 ${item.deviceName || '远端设备'} 的文本`}
                            onClick={() => handleCopyEntry(item)}
                          />
                        </div>
                      )
                    })}
                  </div>
                )}
              </Card>
            </Col>

            {/* 设备状态概况 */}
            <Col xs={24} lg={9}>
              <Card
                title={
                  <Space>
                    <ShieldCheck size={16} color="#2563EB" />
                    <span>本组设备 ({devices.length})</span>
                  </Space>
                }
                extra={
                  <Button type="link" size="small" onClick={() => setActiveTab('settings')}>
                    管理设备 <ChevronRight size={14} />
                  </Button>
                }
                style={{ borderRadius: 16 }}
              >
                {devices.length === 0 ? (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无已配对设备" />
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {devices.map((dev) => (
                      <div
                        key={dev.id}
                        style={{
                          padding: '8px 12px',
                          borderRadius: 8,
                          background: 'rgba(0, 0, 0, 0.02)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                        }}
                      >
                        <Space size={8}>
                          {dev.platform?.toLowerCase().includes('android') ? (
                            <Smartphone size={15} color="#3DDC84" />
                          ) : (
                            <Laptop size={15} color="#00A4EF" />
                          )}
                          <Text strong style={{ fontSize: 13 }}>{dev.name}</Text>
                        </Space>
                        <Tag color={dev.online ? 'green' : 'default'} style={{ borderRadius: 999, fontSize: 11, margin: 0 }}>
                          {dev.online ? '在线' : '离线'}
                        </Tag>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </Col>
          </Row>
        </div>
      )}

      {/* ==================== 2. 【记录】板块 (Records / History) ==================== */}
      {activeTab === 'records' && (
        <div>
          {/* 搜索与类型过滤工具栏 */}
          <Card style={{ borderRadius: 16, marginBottom: 16 }} styles={{ body: { padding: '16px 20px' } }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 14 }}>
              {/* 搜索框 */}
              <Input
                aria-label="搜索剪贴板记录"
                placeholder="搜索剪贴板文本、代码或来源设备..."
                prefix={<Search size={15} color="#9CA3AF" />}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onPressEnter={() => loadHistory(searchQuery)}
                allowClear
                style={{ width: isMobile ? '100%' : 280, borderRadius: 999 }}
              />

              {/* 类型筛选分段控制器 (窄屏纯图标) */}
              <Segmented
                value={historyFilter}
                onChange={(val) => setHistoryFilter(val as any)}
                options={[
                  { value: 'all', icon: <Filter size={15} />, title: '全部' },
                  { value: 'text', icon: <FileText size={15} />, title: '文本' },
                  { value: 'code', icon: <Code2 size={15} />, title: '代码' },
                  { value: 'image', icon: <ImageIcon size={15} />, title: '图片' },
                  { value: 'link', icon: <Globe size={15} />, title: '链接' },
                ].map(o => ({
                  value: o.value,
                  label: (
                    <Tooltip title={o.title}>
                      <div
                        style={{
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          gap: 6, height: 20, minWidth: 20,
                        }}
                      >
                        <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 0 }}>
                          {o.icon}
                        </span>
                        {isMobile ? (
                          <span
                            style={{
                              position: 'absolute', width: 1, height: 1, padding: 0, margin: -1,
                              overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0,
                            }}
                          >
                            {o.title}
                          </span>
                        ) : (
                          <span style={{ lineHeight: '20px' }}>{o.title}</span>
                        )}
                      </div>
                    </Tooltip>
                  ),
                }))}
                style={{ borderRadius: 10, padding: 3 }}
              />

              {/* 操作按钮 (窄屏纯图标) */}
              <Space>
                <Tooltip title="刷新">
                  <Button icon={<RefreshCw size={14} />} onClick={() => loadHistory(searchQuery)} aria-label="刷新">
                    {!isMobile && '刷新'}
                  </Button>
                </Tooltip>
                <Popconfirm
                  title="确定清空所有剪贴板历史记录?"
                  description="此操作不可恢复，请谨慎操作。"
                  okText="清空"
                  okButtonProps={{ danger: true }}
                  onConfirm={handleClearHistory}
                >
                  <Tooltip title="清空历史">
                    <Button danger icon={<Trash2 size={14} />} aria-label="清空历史">
                      {!isMobile && '清空历史'}
                    </Button>
                  </Tooltip>
                </Popconfirm>
              </Space>
            </div>
          </Card>

          {/* 历史记录卡片流 */}
          {historyLoading ? (
            <Card style={{ borderRadius: 16 }}>
              <Skeleton active paragraph={{ rows: 6 }} />
            </Card>
          ) : filteredHistory.length === 0 ? (
            <Card style={{ borderRadius: 16 }}>
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={searchQuery ? '未找到符合条件的剪贴板记录' : '暂无剪贴板历史记录'}
              />
            </Card>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {filteredHistory.map((item) => {
                const type = detectType(item)
                return (
                  <Card
                    key={item.id}
                    hoverable
                    style={{
                      borderRadius: 14,
                      transition: 'all 0.2s ease',
                    }}
                    styles={{ body: { padding: isMobile ? '12px 14px' : '16px 20px' } }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 14, flexWrap: 'wrap' }}>
                      {/* 左侧内容区 */}
                      <div style={{ flex: 1, minWidth: 0 }}>
                        {/* 顶栏元数据 (窄屏: 设备名省略 + 只留相对时间) */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, minWidth: 0 }}>
                          <Tag
                            color={
                              type === 'image'
                                ? 'green'
                                : type === 'code'
                                ? 'blue'
                                : type === 'link'
                                ? 'purple'
                                : 'default'
                            }
                            style={{ borderRadius: 6, margin: 0, fontSize: 11, flexShrink: 0 }}
                          >
                            {type === 'image'
                              ? '高清图片'
                              : type === 'code'
                              ? '代码片段'
                              : type === 'link'
                              ? '网页链接'
                              : '纯文本'}
                          </Tag>
                          <Text
                            type="secondary"
                            ellipsis
                            style={{
                              fontSize: 12,
                              flex: 1,
                              minWidth: 0,
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {item.deviceName || '远端设备'}
                          </Text>
                          <Text type="secondary" style={{ fontSize: 11, opacity: 0.7, whiteSpace: 'nowrap', flexShrink: 0 }}>
                            {isMobile ? dayjs(item.createdAt).fromNow() : `· ${dayjs(item.createdAt).format('YYYY-MM-DD HH:mm:ss')} (${dayjs(item.createdAt).fromNow()})`}
                          </Text>
                        </div>

                        {/* 内容渲染 */}
                        {type === 'image' && item.imageRef ? (
                          <div>
                            <AuthorizedImage
                              imageRef={item.imageRef}
                              style={{ maxHeight: 200, maxWidth: 360, borderRadius: 8, objectFit: 'contain' }}
                            />
                          </div>
                        ) : type === 'code' ? (
                          <div
                            style={{
                              padding: '12px 14px',
                              background: 'rgba(0, 0, 0, 0.04)',
                              borderRadius: 8,
                              fontFamily: 'Consolas, Monaco, monospace',
                              fontSize: 13,
                              lineHeight: 1.5,
                              wordBreak: 'break-word',
                              whiteSpace: 'pre-wrap',
                              maxHeight: isMobile ? 160 : 240,
                              overflowY: 'auto',
                            }}
                          >
                            {item.text}
                          </div>
                        ) : type === 'link' ? (
                          <a
                            href={item.text ?? '#'}
                            target="_blank"
                            rel="noreferrer"
                            style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#2563EB', minWidth: 0 }}
                          >
                            <ExternalLink size={14} color="#2563EB" style={{ flexShrink: 0 }} />
                            <Paragraph
                              ellipsis={{ rows: isMobile ? 2 : 3, tooltip: { title: item.text } }}
                              style={{ fontSize: 14, wordBreak: 'break-all', color: '#2563EB', flex: 1, minWidth: 0, lineHeight: 1.5, margin: 0 }}
                            >
                              {item.text}
                            </Paragraph>
                          </a>
                        ) : (
                          <Paragraph
                            ellipsis={{ rows: isMobile ? 3 : 4, expandable: true, symbol: '展开全文' }}
                            style={{ margin: 0, fontSize: 14, lineHeight: 1.6, wordBreak: 'break-word', whiteSpace: 'pre-wrap' }}
                          >
                            {item.text}
                          </Paragraph>
                        )}
                      </div>

                      {/* 右侧快捷操作按钮 */}
                      <Space size={4} style={{ flexShrink: 0, flexWrap: 'wrap' }}>
                        <Tooltip title={item.type === 'Image' ? '复制图片到剪贴板' : '复制文本到剪贴板'}>
                          <Button
                            type="primary"
                            size="middle"
                            icon={<Copy size={15} />}
                            aria-label={item.type === 'Image' ? `复制来自 ${item.deviceName || '远端设备'} 的图片` : `复制来自 ${item.deviceName || '远端设备'} 的文本`}
                            onClick={() => handleCopyEntry(item)}
                            style={{ borderRadius: 8 }}
                          >
                            {!isMobile && '复制'}
                          </Button>
                        </Tooltip>
                        <Popconfirm
                          title="确定删除此条记录?"
                          okText="删除"
                          okButtonProps={{ danger: true }}
                          onConfirm={() => handleDeleteEntry(item.id)}
                        >
                          <Tooltip title="删除该条记录">
                            <Button
                              type="text"
                              danger
                              icon={<Trash2 size={15} />}
                              aria-label={`删除来自 ${item.deviceName || '远端设备'} 的记录`}
                              style={{ borderRadius: 8 }}
                            />
                          </Tooltip>
                        </Popconfirm>
                      </Space>
                    </div>
                  </Card>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* ==================== 2.5 【文件互传】板块 (即时传输面板) ==================== */}
      {activeTab === 'files' && <FileTransferPanel devices={devices} receivedFiles={receivedFiles} requestedFiles={requestedFiles} respondedEvents={respondedEvents} deletedFileIds={deletedFileIds} />}

      {/* ==================== 3. 【设置与设备】板块 (Settings & Devices) ==================== */}
      {activeTab === 'settings' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

          {/* 用户ID编辑 (移动端顶栏不展示,收在这里) */}
          {isMobile && (
            <Card style={{ borderRadius: 16 }} styles={{ body: { padding: '14px 16px' } }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                {editingName ? (
                  <label htmlFor="mobile-user-id-input" style={{ flexShrink: 0 }}>
                    <Text type="secondary" style={{ fontSize: 13 }}>用户ID</Text>
                  </label>
                ) : (
                  <Text type="secondary" style={{ fontSize: 13, flexShrink: 0 }}>用户ID</Text>
                )}
                {editingName ? (
                  <>
                    <Input
                      id="mobile-user-id-input"
                      size="small"
                      value={nameInput}
                      onChange={(e) => setNameInput(e.target.value)}
                      maxLength={32}
                      style={{ flex: 1, minWidth: 0, fontFamily: 'Consolas, monospace' }}
                      onPressEnter={doRename}
                    />
                    <Button size="small" type="primary" onClick={doRename}>保存</Button>
                    <Button size="small" onClick={() => setEditingName(false)}>取消</Button>
                  </>
                ) : (
                  <>
                    <Text
                      strong
                      style={{
                        fontFamily: 'Consolas, monospace', fontSize: 14, flex: 1, minWidth: 0,
                        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      }}
                    >
                      {userName || uid}
                    </Text>
                    <Tooltip title="修改用户ID">
                      <Button type="text" size="small" icon={<Pencil size={13} />} onClick={() => setEditingName(true)} aria-label="修改用户ID" />
                    </Tooltip>
                  </>
                )}
              </div>
            </Card>
          )}

          {/* 设备列表与同步日志 (生成配对码收在设备卡头) */}
          <Row gutter={[16, 16]}>
            {/* 我的设备列表 */}
            <Col xs={24} lg={15}>
              <Card
                title={
                  <Space>
                    <Monitor size={16} color="#2563EB" />
                    <span>本组已授权设备 ({devices.length})</span>
                  </Space>
                }
                extra={
                  <Space size={4} wrap>
                    <Button
                      type="primary"
                      size="small"
                      icon={<KeyRound size={13} />}
                      loading={pairLoading}
                      onClick={genCode}
                      style={{ borderRadius: 6, fontWeight: 600 }}
                    >
                      生成配对码
                    </Button>
                    <Button type="link" size="small" icon={<RefreshCw size={13} />} onClick={loadAll}>
                      刷新
                    </Button>
                  </Space>
                }
                style={{ borderRadius: 16, height: '100%' }}
                styles={{ header: { flexWrap: 'wrap', gap: 6 }, body: { overflow: 'auto' } }}
              >
                {devices.length === 0 ? (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="本组暂无已配对设备" />
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {devices.map((dev) => (
                      <div
                        key={dev.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '12px 16px',
                          background: 'rgba(0, 0, 0, 0.02)',
                          borderRadius: 12,
                          border: '1px solid rgba(0, 0, 0, 0.04)',
                          gap: 12,
                          flexWrap: 'wrap',
                        }}
                      >
                        {/* 左侧: 设备图标 + 设备名称 + 在线指示灯 */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 200, flex: 1 }}>
                          <div
                            style={{
                              width: 40,
                              height: 40,
                              borderRadius: 10,
                              background: dev.online ? 'rgba(16, 185, 129, 0.12)' : 'rgba(156, 163, 175, 0.12)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              color: dev.online ? '#10B981' : '#6B7280',
                              flexShrink: 0,
                            }}
                          >
                            {dev.platform?.toLowerCase().includes('android') || dev.platform?.toLowerCase().includes('ios') || dev.platform?.toLowerCase().includes('iphone') ? (
                              <Smartphone size={20} />
                            ) : dev.platform?.toLowerCase().includes('win') ? (
                              <Laptop size={20} />
                            ) : (
                              <Monitor size={20} />
                            )}
                          </div>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'nowrap' }}>
                              <span
                                style={{
                                  fontWeight: 600,
                                  fontSize: 14,
                                  whiteSpace: 'nowrap',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {dev.name}
                              </span>
                              {dev.online ? (
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 5,
                                    fontSize: 11,
                                    color: '#10B981',
                                    background: 'rgba(16, 185, 129, 0.12)',
                                    padding: '2px 8px',
                                    borderRadius: 999,
                                    whiteSpace: 'nowrap',
                                    flexShrink: 0,
                                    fontWeight: 500,
                                  }}
                                >
                                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#10B981' }} />
                                  在线
                                </span>
                              ) : (
                                <span
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 5,
                                    fontSize: 11,
                                    color: '#9CA3AF',
                                    background: 'rgba(156, 163, 175, 0.12)',
                                    padding: '2px 8px',
                                    borderRadius: 999,
                                    whiteSpace: 'nowrap',
                                    flexShrink: 0,
                                  }}
                                >
                                  <span style={{ width: 6, height: 6, borderRadius: '50%', background: '#9CA3AF' }} />
                                  离线
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: 12, color: '#9CA3AF', marginTop: 2, whiteSpace: 'nowrap' }}>
                              最后活跃: {dayjs(dev.lastSeenAt).fromNow()}
                            </div>
                          </div>
                        </div>

                        {/* 右侧: 平台 Tag + IP + 移除按钮 */}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
                          <Tag
                            color={
                              dev.platform?.includes('Android')
                                ? 'green'
                                : dev.platform?.includes('iOS') || dev.platform?.includes('iPhone')
                                ? 'orange'
                                : dev.platform?.includes('Windows')
                                ? 'blue'
                                : dev.platform?.includes('macOS') || dev.platform?.includes('Mac')
                                ? 'purple'
                                : 'cyan'
                            }
                            style={{ borderRadius: 6, margin: 0, fontSize: 12, whiteSpace: 'nowrap' }}
                          >
                            {dev.platform || 'Unknown'}
                          </Tag>
                          <span
                            style={{
                              fontSize: 12,
                              color: '#6B7280',
                              fontFamily: 'Consolas, monospace',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {dev.ip || '-'}
                          </span>
                          <Popconfirm
                            title={`确定移除设备「${dev.name}」?`}
                            okText="移除"
                            okButtonProps={{ danger: true }}
                            onConfirm={() => removeDev(dev.id, dev.name)}
                          >
                            <Button type="text" size="small" danger icon={<Trash2 size={15} />} aria-label={`移除设备 ${dev.name}`} />
                          </Popconfirm>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </Col>

            {/* 同步日志 */}
            <Col xs={24} lg={9}>
              <Card
                title={
                  <Space>
                    <Clock size={16} color="#2563EB" />
                    <span>近期同步活动</span>
                  </Space>
                }
                style={{ borderRadius: 16, height: '100%' }}
                styles={{ body: { overflow: 'auto', maxHeight: 380 } }}
              >
                {activities.length === 0 ? (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无同步日志" />
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {activities.map((a) => (
                      <div key={a.id} style={{ fontSize: 13 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <Tag
                            color={a.action === 'push' ? 'green' : a.action === 'connect' ? 'blue' : 'red'}
                            style={{ borderRadius: 4, margin: 0, fontSize: 11 }}
                          >
                            {a.action === 'push' ? '推送' : a.action === 'connect' ? '连接' : '删除'}
                          </Tag>
                          <Text strong>{a.deviceName}</Text>
                        </div>
                        {a.content ? (
                          <div style={{ fontSize: 12, color: '#6B7280', marginTop: 2, wordBreak: 'break-all' }}>
                            {a.content}
                          </div>
                        ) : null}
                        <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 2 }}>{dayjs(a.createdAt).fromNow()}</div>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            </Col>
          </Row>
        </div>
      )}

      {/* ==================== 配对码弹窗 (方案 1 扫码直连 + 方案 2 纯 6 位数字码) ==================== */}
      <Modal
        open={pairing !== null}
        onCancel={closePairingModal}
        footer={null}
        centered
        width={400}
        title={
          <Space>
            <QrIcon size={18} color="#2563EB" />
            <span style={{ fontWeight: 600 }}>添加新设备</span>
          </Space>
        }
      >
        {pairing && (
          <div style={{ textAlign: 'center', padding: '8px 0 4px 0' }}>
            {/* 方案 1: 动态二维码展示区 */}
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
              <div
                style={{
                  padding: 12,
                  background: '#FFFFFF',
                  borderRadius: 16,
                  border: '1px solid rgba(0, 0, 0, 0.08)',
                  boxShadow: '0 4px 16px rgba(0,0,0,0.04)',
                }}
              >
                <QRCode
                  value={pairing.qrPayload || `${window.location.origin}/index?pairCode=${pairing.code}`}
                  size={160}
                  bordered={false}
                />
              </div>
            </div>
            <div style={{ fontSize: 13, color: '#4B5563', fontWeight: 500, marginBottom: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
              <Smartphone size={16} color="#2563EB" />
              <span>手机使用系统相机或扫一扫，即可一秒直连</span>
            </div>

            {/* 分隔线与方案 2 提示 */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                color: '#9CA3AF',
                fontSize: 12,
                margin: '12px 0',
              }}
            >
              <div style={{ flex: 1, height: 1, background: 'rgba(0,0,0,0.06)' }} />
              <span>或在其他设备输入 6 位验证码</span>
              <div style={{ flex: 1, height: 1, background: 'rgba(0,0,0,0.06)' }} />
            </div>

            {/* 方案 2: 6 位纯数字卡片 */}
            <div
              style={{
                background: 'rgba(37, 99, 235, 0.06)',
                borderRadius: 14,
                padding: '12px 16px',
                border: '1px dashed rgba(37, 99, 235, 0.3)',
                marginBottom: 14,
              }}
            >
              <div
                style={{
                  fontFamily: 'Consolas, Monaco, monospace',
                  fontSize: 32,
                  fontWeight: 700,
                  letterSpacing: 6,
                  color: '#2563EB',
                  userSelect: 'all',
                }}
              >
                {pairing.code.slice(0, 3)} {pairing.code.slice(3)}
              </div>
              <div style={{ fontSize: 11, color: '#6B7280', marginTop: 2 }}>
                单向接入 · 无需二次确认
              </div>
            </div>

            {/* 倒计时 & 提示 */}
            <div style={{ fontSize: 12, color: '#9CA3AF', marginBottom: 12 }}>
              验证码有效时间剩余: <Text strong style={{ color: '#F59E0B' }}>{countdown}</Text>
            </div>

            <div style={{ fontSize: 12, color: '#6B7280', marginBottom: 16, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}>
              <div>配对码用于加入本组，新设备还需填写服务器接入码。</div>
              <div style={{ color: '#EF4444', display: 'flex', alignItems: 'center', gap: 4 }}>
                <AlertTriangle size={13} color="#EF4444" />
                <span>关闭对话框后配对码将立即失效。</span>
              </div>
            </div>

            {/* 操作按钮 */}
            <Space size={10}>
              <Button
                type="primary"
                icon={<Copy size={14} />}
                onClick={() => {
                  navigator.clipboard.writeText(pairing.code)
                  message.success('已复制 6 位验证码！')
                }}
                style={{ borderRadius: 8 }}
              >
                复制 6 位验证码
              </Button>
              <Button onClick={closePairingModal} style={{ borderRadius: 8 }}>
                完成并关闭
              </Button>
            </Space>
          </div>
        )}
      </Modal>

      {/* ==================== 移动端:底部导航栏 + 悬浮推送按钮 + 推送抽屉 ==================== */}
      {isMobile && (
        <>
          {/* 悬浮推送按钮:仅总览页出现 */}
          {activeTab === 'home' && (
            <Tooltip title="快速同步">
              <Button
                type="primary"
                shape="circle"
                icon={<Send size={20} />}
                aria-label="快速同步"
                onClick={() => setPushOpen(true)}
                style={{
                  position: 'fixed', right: 16, bottom: 76, width: 48, height: 48, zIndex: 90,
                  boxShadow: '0 6px 16px rgba(37, 99, 235, 0.45)',
                }}
              />
            </Tooltip>
          )}
          {/* 底部导航栏 (图标 + 小字标签,App 标准模式) */}
          <nav
            style={{
              position: 'fixed', bottom: 0, left: 0, right: 0, zIndex: 100,
              display: 'flex', background: '#FFFFFF', borderTop: '1px solid rgba(0, 0, 0, 0.08)',
              paddingBottom: 'env(safe-area-inset-bottom)',
            }}
          >
            {([
              { key: 'home', icon: <Home size={20} />, label: '总览' },
              { key: 'records', icon: <Clock size={20} />, label: '记录' },
              { key: 'files', icon: <HardDrive size={20} />, label: '文件' },
              { key: 'settings', icon: <Settings size={20} />, label: '设置' },
            ] as const).map(t => (
              <div
                key={t.key}
                onClick={() => setActiveTab(t.key)}
                style={{
                  flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2,
                  padding: '6px 0 8px', cursor: 'pointer',
                  color: activeTab === t.key ? '#2563EB' : '#6B7280',
                }}
              >
                {t.icon}
                <span style={{ fontSize: 11, fontWeight: activeTab === t.key ? 600 : 400 }}>{t.label}</span>
              </div>
            ))}
          </nav>
          {/* 快速推送底部抽屉 (高度贴合内容) */}
          <Drawer
            title={
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 16, fontWeight: 600 }}>快速同步</span>
                {targetPicker}
              </div>
            }
            placement="bottom"
            open={pushOpen}
            onClose={() => setPushOpen(false)}
            height="78vh"
            styles={{ header: { padding: '14px 16px' }, body: { padding: 16, display: 'flex', flexDirection: 'column', minHeight: 0 } }}
          >
            {chatPanel}
          </Drawer>
        </>
      )}
    </div>
  )
}
