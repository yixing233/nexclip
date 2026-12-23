import { useEffect, useState, type ComponentProps } from 'react'
import { Image } from 'antd'
import { fetchImage } from '../api'

export default function AuthorizedImage({ imageRef, ...props }: ComponentProps<typeof Image> & { imageRef?: string | null }) {
  const [source, setSource] = useState<{ ref: string; url: string }>()
  useEffect(() => {
    if (!imageRef) return
    const controller = new AbortController()
    let url: string | undefined
    fetchImage(imageRef, controller.signal).then(blob => {
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      setSource({ ref: imageRef, url })
    }).catch(() => { if (!controller.signal.aborted) setSource({ ref: imageRef, url: '' }) })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [imageRef])
  if (!source || source.ref !== imageRef) return null
  return source.url ? <Image {...props} src={source.url} /> : <span>图片不可用</span>
}
