import { randomBytes } from 'node:crypto'
import { PostgreSqlContainer } from '@testcontainers/postgresql'

/** Published to this computer alone: Docker's own default is every address it has. */
class LocalPostgres extends PostgreSqlContainer {
  protected override async beforeContainerCreated(): Promise<void> {
    const published = this.hostConfig.PortBindings as Record<string, { HostIp?: string }[]>
    for (const binding of Object.values(published).flat()) binding.HostIp = '127.0.0.1'
  }
}

/** A PostgreSQL for one run, with the label README.md finds one left behind by. */
export const startPostgres = () =>
  new LocalPostgres('postgres:17-alpine')
    .withPassword(randomBytes(16).toString('hex'))
    .withLabels({ 'schoolforbots.isolated-school': 'true' })
    .start()
