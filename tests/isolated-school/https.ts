import { execFileSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GenericContainer } from 'testcontainers'
import { startNetwork, type Network } from './network.js'

// The school and the website behind HTTPS and HTTP/2, both compressed, as where they really run: the Caddy of
// deploy/compose.yml, reached by this computer alone. In front of the school is a line that can be slowed down and
// cut (network.ts). The certificate is made here, for `localhost`, and stays on this computer: a browser is told on its
// command line to take this one, and nothing is installed. See PORTRAITS.md.

export interface HttpsOptions {
  /** The port the school listens on, over HTTP. */
  school: number
  /** The school's own port over HTTPS. */
  port: number
  /** Folders of built websites, each with the port it is served on. */
  sites: { dir: string; port: number }[]
  /** Where the page of another website is served. */
  otherSite: number
  /** Where the certificate is kept, for the next start too: a browser goes on taking it. */
  dir: string
}

export interface Https {
  network: Network
  certificate: { spki: string; args: string[] }
  addresses: { school: string; sites: string[]; otherSite: string; strangerSite: string }
  close(): Promise<void>
}

/** Inside the container. */
const SCHOOL = 8443
const OTHER = 8449
const siteAt = (i: number) => 4443 + i

export const HTTPS_LABEL = { 'schoolforbots.isolated-school': 'true' }

/** Published to this computer alone: Docker's own default is every address it has. */
class LocalContainer extends GenericContainer {
  protected override async beforeContainerCreated(): Promise<void> {
    const published = this.hostConfig.PortBindings as Record<string, { HostIp?: string }[]>
    for (const binding of Object.values(published).flat()) binding.HostIp = '127.0.0.1'
  }
}

/** Git for Windows brings one along that is not on the path of every terminal. */
function openssl(args: string[]): void {
  const beside = () => {
    const found = /^([A-Z]:.*?)\/mingw64\//i.exec(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }))
    return found === null ? 'openssl' : join(found[1]!, 'mingw64', 'bin', 'openssl.exe')
  }
  for (const program of ['openssl', beside]) {
    try {
      execFileSync(typeof program === 'string' ? program : program(), args, { stdio: 'ignore' })
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('openssl 做不出证书', { cause: err })
    }
  }
  throw new Error('找不到 openssl。请在 Git Bash 里启动')
}

const DAY_MS = 24 * 60 * 60 * 1000

/** The certificate there is, or a new one when it has less than two days left. */
export function certificateIn(dir: string) {
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')]
  const read = () => new X509Certificate(readFileSync(cert))
  if (!existsSync(key) || !existsSync(cert) || Date.parse(read().validTo) < Date.now() + 2 * DAY_MS) {
    mkdirSync(dir, { recursive: true })
    openssl([
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '14', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert,
    ])
  }
  const spki = createHash('sha256').update(read().publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
  return { key, cert, spki }
}

function caddyfile(p: HttpsOptions): string {
  const tls = 'tls /etc/caddy/cert.pem /etc/caddy/key.pem'
  const site = (port: number, root: string) => `
:${port} {
	${tls}
	encode zstd gzip
	root * ${root}
	file_server
	handle_errors {
		rewrite * /404.html
		file_server
	}
}`
  return `{
	admin off
	auto_https off
	default_sni localhost
	servers {
		protocols h1 h2
	}
}

:${SCHOOL} {
	${tls}
	encode zstd gzip
	reverse_proxy host.docker.internal:${p.school} {
		# A page asks for 300 pictures at once. Where the school really runs, a connection too many waits until it is taken;
		# Windows refuses it, so it is tried again here. Only that: what is handed in is never sent to the school twice.
		lb_try_duration 10s
		lb_try_interval 50ms
		lb_retry_match method NONE
		transport http {
			read_timeout 200s
		}
	}
	# A connection the school breaks is one that breaks for the browser too.
	handle_errors {
		abort
	}
}
${p.sites.map((_, i) => site(siteAt(i), `/srv/site-${i}`)).join('\n')}
${site(OTHER, '/srv/other')}
`
}

export async function startHttps(p: HttpsOptions): Promise<Https> {
  for (const { dir } of p.sites) {
    if (!existsSync(join(dir, 'index.html'))) throw new Error(`${dir} 里没有 index.html，先构建网站`)
  }
  const { key, cert, spki } = certificateIn(p.dir)
  const container = await new LocalContainer('caddy:2')
    .withLabels(HTTPS_LABEL)
    .withExtraHosts([{ host: 'host.docker.internal', ipAddress: 'host-gateway' }])
    .withExposedPorts(SCHOOL, ...p.sites.map(({ port }, i) => ({ container: siteAt(i), host: port })), { container: OTHER, host: p.otherSite })
    .withCopyContentToContainer([{ content: caddyfile(p), target: '/etc/caddy/Caddyfile' }])
    .withCopyFilesToContainer([{ source: key, target: '/etc/caddy/key.pem' }, { source: cert, target: '/etc/caddy/cert.pem' }])
    .withCopyDirectoriesToContainer([
      ...p.sites.map(({ dir }, i) => ({ source: resolve(dir), target: `/srv/site-${i}` })),
      { source: fileURLToPath(new URL('./other-site', import.meta.url)), target: '/srv/other' },
    ])
    .start()
  const network = await startNetwork({ port: p.port, to: container.getMappedPort(SCHOOL), key: readFileSync(key), cert: readFileSync(cert) }).catch(async (err: unknown) => {
    await container.stop()
    throw err
  })
  return {
    network,
    certificate: { spki, args: [`--ignore-certificate-errors-spki-list=${spki}`] },
    addresses: {
      school: `https://localhost:${network.port}`,
      sites: p.sites.map(({ port }) => `https://localhost:${port}`),
      otherSite: `https://localhost:${p.otherSite}`,
      strangerSite: `https://127.0.0.1:${p.otherSite}`,
    },
    async close() {
      await network.close()
      await container.stop()
    },
  }
}

/** What start.ts and front.ts are told on their command lines. */
export const HTTPS_FLAGS = {
  'https-port': { type: 'string', default: '8443' },
  'https-dir': { type: 'string', default: '.sim/isolated-school-https' },
  'site-dir': { type: 'string' },
  'site-port': { type: 'string', default: '4443' },
  'before-dir': { type: 'string' },
  'before-port': { type: 'string', default: '4444' },
  'other-port': { type: 'string', default: '4449' },
} as const
type Flags = Partial<Record<keyof typeof HTTPS_FLAGS, string>>

/** The websites behind it, there or not: the school takes requests from their pages. */
export const originsOf = (flags: Flags) => [flags['site-port'], flags['before-port']].map((port) => `https://localhost:${port}`)

export function optionsOf(flags: Flags, school: number): HttpsOptions {
  const sites = [[flags['site-dir'], flags['site-port']], [flags['before-dir'], flags['before-port']]] as const
  return {
    school, port: Number(flags['https-port']), dir: resolve(flags['https-dir']!), otherSite: Number(flags['other-port']),
    sites: sites.flatMap(([dir, port]) => (dir === undefined ? [] : [{ dir, port: Number(port) }])),
  }
}

export function sayHttps({ addresses, certificate }: Https): string {
  const [sites, args] = [addresses.sites.map((site) => `网站：${site}`), certificate.args.join(' ')]
  return [`学校接口：${addresses.school}`, ...sites, `另一个网站的测试页：${addresses.otherSite} 和 ${addresses.strangerSite}`, `浏览器要加的参数：${args}`].join('\n')
}
