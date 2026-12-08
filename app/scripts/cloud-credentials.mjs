import fs from 'node:fs'
import path from 'node:path'
import { app, safeStorage } from 'electron'

const argument = name => process.argv[process.argv.indexOf(name) + 1]
const source = argument('--source-settings')
const userData = argument('--isolated-user-data')
const respond = (value, status) => {
  process.stdout.write('JOT_CLOUD_CREDENTIALS ' + JSON.stringify(value) + '\n', () => app.exit(status))
}

try {
  if (!source || !userData || !path.isAbsolute(source) || !path.isAbsolute(userData)) throw new Error('参数无效')
  app.setPath('userData', userData)
  app.setAppLogsPath(path.join(userData, 'logs'))
  app.disableHardwareAcceleration()
  process.stderr.write('JOT_CLOUD_HELPER_STAGE loaded\n')
  void app.whenReady().then(() => {
    process.stderr.write('JOT_CLOUD_HELPER_STAGE ready\n')
    try {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('系统加密不可用')
      const settings = JSON.parse(fs.readFileSync(source, 'utf8'))
      if (typeof settings.credentialsEnc !== 'string' || !settings.credentialsEnc.startsWith('enc:')) throw new Error('凭证格式无效')
      const credentials = JSON.parse(safeStorage.decryptString(Buffer.from(settings.credentialsEnc.slice(4), 'base64')))
      if (typeof credentials.accessKeyId !== 'string' || !credentials.accessKeyId || typeof credentials.secretAccessKey !== 'string' || !credentials.secretAccessKey) throw new Error('凭证内容无效')
      respond({ ok: true, credentials: { accessKeyId: credentials.accessKeyId, secretAccessKey: credentials.secretAccessKey } }, 0)
    } catch { respond({ ok: false, error: '系统无法解密已保存的 S3 凭证' }, 1) }
  })
} catch {
  respond({ ok: false, error: '系统无法解密已保存的 S3 凭证' }, 1)
}
