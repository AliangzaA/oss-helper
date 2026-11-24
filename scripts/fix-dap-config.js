// 补救大湃旧二维码：改 OSS 上 config.json 的 apk 字段，并同步修好的 download.html
const { app, safeStorage } = require('electron')
const fs = require('fs')
const path = require('path')
const OSS = require('ali-oss')

/** 要修的 config 在桶里的路径 */
const configKey = 'apk/大湃/config.json'

/** 确认存在的安装包路径 */
const apkKey = 'apk/大湃/安卓/大湃2.0.6.apk'

/** 线上分流页路径 */
const pageKey = 'apk/download.html'

/** 仓库根目录 */
const root = path.join(__dirname, '..')

/** 本地修好的 download.html */
const pageFile = path.join(root, 'download.html')

// 裸跑 electron 脚本时 userData 会落到 Electron/，改成和正式应用同一目录
app.setName('oss-helper')

/**
 * 解密 stores.json 里的密钥
 * @param {unknown} packed
 * @returns {string}
 */
function openSecret(packed) {
  // 旧数据可能是明文字符串
  if (typeof packed === 'string') {
    return packed
  }

  /** 密文字段 */
  const enc = packed && typeof packed === 'object' ? String(packed.enc || '') : ''

  // 空密文就是没填
  if (!enc) {
    return ''
  }

  return safeStorage.decryptString(Buffer.from(enc, 'base64'))
}

/**
 * 读本机 OSS Helper 保存的存储配置
 * @returns {{ accessKeyId: string, accessKeySecret: string, region: string, endpoint: string, bucket: string, domain: string }}
 */
function loadStore() {
  /** 候选 stores.json 路径：正式应用目录优先 */
  const candidates = [
    path.join(app.getPath('userData'), 'stores.json'),
    path.join(process.env.HOME || '', 'Library/Application Support/oss-helper/stores.json')
  ]
  /** 实际用到的文件 */
  const file = candidates.find((item) => fs.existsSync(item))

  // 没配过存储
  if (!file) {
    throw new Error(`找不到 stores.json，试过：${candidates.join(' ; ')}`)
  }

  console.log(`读取本机配置：${file}`)

  /** 磁盘 JSON */
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  /** 列表 */
  const stores = Array.isArray(data.stores) ? data.stores : []
  /** 当前选中的那条，没有就取第一条 */
  const hit =
    stores.find((item) => item && item.id === data.active) ||
    stores.find((item) => item && item.id)

  // 一条都没有
  if (!hit) {
    throw new Error('stores.json 里没有 OSS 配置')
  }

  /** 明文密钥 */
  const accessKeySecret = openSecret(hit.accessKeySecret)

  // 密钥解不开或为空
  if (!accessKeySecret) {
    throw new Error('AccessKeySecret 为空，无法连 OSS')
  }

  return {
    accessKeyId: String(hit.accessKeyId || ''),
    accessKeySecret,
    region: String(hit.region || ''),
    endpoint: String(hit.endpoint || ''),
    bucket: String(hit.bucket || ''),
    domain: String(hit.domain || '').trim()
  }
}

/**
 * 创建 OSS 客户端
 * @param {ReturnType<typeof loadStore>} store
 */
function createClient(store) {
  /** SDK 参数 */
  const options = {
    accessKeyId: store.accessKeyId,
    accessKeySecret: store.accessKeySecret,
    bucket: store.bucket,
    secure: true,
    timeout: 60 * 1000
  }

  // 填了 Endpoint 就按它连
  if (store.endpoint) {
    options.endpoint = store.endpoint
    options.cname = false
  } else {
    options.region = store.region
  }

  return new OSS(options)
}

app.whenReady().then(async () => {
  try {
    /** 本机保存的 OSS 配置 */
    const store = loadStore()
    /** OSS 客户端 */
    const client = createClient(store)

    console.log(`桶：${store.bucket}`)
    console.log(`检查安装包：${apkKey}`)

    /** 安装包是否存在 */
    try {
      await client.head(apkKey)
      console.log('安装包存在 ✓')
    } catch (err) {
      throw new Error(`安装包不存在或无权访问：${apkKey}（${err && err.message ? err.message : err}）`)
    }

    console.log(`读取：${configKey}`)
    /** 当前 config 内容 */
    const got = await client.get(configKey)
    /** 原文 */
    const raw = got.content ? got.content.toString('utf8') : '{}'
    /** 解析后的对象 */
    const config = JSON.parse(raw)

    console.log('修改前 apk =', JSON.stringify(config.apk || ''))

    // 清空默认 APK：旧二维码里的 apk= 参数会自己生效，不再被错误半截路径盖掉
    config.apk = ''

    /** 写回的 JSON */
    const text = `${JSON.stringify(config, null, 2)}\n`
    await client.put(configKey, Buffer.from(text, 'utf8'), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache'
      }
    })
    console.log('已清空 config.apk ✓（二维码路径将直接生效）')

    // 本地有修好的分流页就一并上传，避免以后再写「安卓/xxx.apk」又踩坑
    if (fs.existsSync(pageFile)) {
      console.log(`上传：${pageKey}`)
      await client.put(pageKey, pageFile, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache'
        }
      })
      console.log('download.html 已更新 ✓')
    } else {
      console.warn(`本地没有 ${pageFile}，跳过分流页上传`)
    }

    /** 公开域名，方便打印自测链接 */
    const host = store.domain || 'dl.yepaiapp.com'
    console.log('')
    console.log('请在浏览器打开验证：')
    console.log(
      `https://${host}/apk/download.html?v=4&apk=apk/%E5%A4%A7%E6%B9%83/%E5%AE%89%E5%8D%93/%E5%A4%A7%E6%B9%832.0.6.apk`
    )
    console.log(`直链：https://${host}/${encodeURI(apkKey)}`)
  } catch (err) {
    console.error('失败：', err && err.message ? err.message : err)
    app.exit(1)
    return
  }

  app.quit()
})
