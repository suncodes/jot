import type { CloudConnection } from './cloud'

const fields = ['v', 'endpoint', 'bucket', 'region', 'prefix', 'pathStyle', 'passphrase']

export function makeCloudInvite(connection: CloudConnection, passphrase: string): string {
  const url = new URL('jot://join')
  url.search = new URLSearchParams({ v: '1', endpoint: connection.endpoint, bucket: connection.bucket,
    region: connection.region, prefix: connection.prefix, pathStyle: connection.forcePathStyle ? '1' : '0', passphrase }).toString()
  return url.toString()
}

export function readCloudInvite(value: string): { connection: CloudConnection; passphrase: string } {
  const url = new URL(value.trim())
  const params = url.searchParams
  if (value.length > 12000 || url.protocol !== 'jot:' || url.host !== 'join' || url.pathname || url.hash || url.username || url.password
    || [...params].length !== fields.length || fields.some(key => params.getAll(key).length !== 1)
    || params.get('v') !== '1' || !['0', '1'].includes(params.get('pathStyle')!)) throw new Error('邀请链接无效，请重新复制')
  const connection = { endpoint: params.get('endpoint')!, bucket: params.get('bucket')!, region: params.get('region')!,
    prefix: params.get('prefix')!, forcePathStyle: params.get('pathStyle') === '1' }
  const passphrase = params.get('passphrase')!
  if (!connection.bucket || !connection.region || passphrase.trim().length < 8 || passphrase.length > 128) throw new Error('邀请链接无效，请重新复制')
  return { connection, passphrase }
}
