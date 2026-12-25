import { mkdir, writeFile } from 'node:fs/promises'
import { verifiedSql } from '../src/adapters/migrations.js'

const files = await verifiedSql(new URL('../../migrations/', import.meta.url))
const bundle = new URL('../migrations/', import.meta.url)
await mkdir(bundle, { recursive: true })
for (const { name, sql } of files) await writeFile(new URL(name, bundle), sql)
await verifiedSql()
