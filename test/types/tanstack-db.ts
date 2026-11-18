// Type-level checks, compiled by `npm run typecheck`. Nothing here runs.
import { createCollection } from '@tanstack/db'
import { createElectricClient } from '../../src/client/index.js'
import { createCollectionOptions } from '../../src/tanstack-db/index.js'
import { schema } from '../fixtures/generated/schema.js'

const synced = createCollectionOptions(createElectricClient(schema, { url: 'http://localhost/api/electric' }))

// --- rows follow the schema, keys are strings
const tasks = createCollection(synced('Task'))
const title: string = tasks.get('t')!.title
const createdAt: Date = tasks.get('t')!.createdAt
tasks.insert({ id: 't', projectId: 'p', title: 'x', createdAt: new Date() })
tasks.update('t', (task) => void (task.title = 'y'))
// @ts-expect-error a task needs a title
tasks.insert({ id: 't', projectId: 'p', createdAt: new Date() })
// @ts-expect-error title is a string
tasks.update('t', (task) => void (task.title = 1))

// --- a selection narrows the row
const team = createCollection(synced('User', { select: { name: true } }))
const name: string = team.get('u')!.name
// @ts-expect-error email is not selected
team.get('u')!.email

// --- models read as several shapes have the merged row
const videos = createCollection(synced('Video'))
const duration: number = videos.get('v')!.duration
const isPublic: boolean = videos.get('v')!.public
const assets = createCollection(synced('Asset'))
const camera: string | undefined = assets.get('a')!.camera

// @ts-expect-error not a model
synced('Nope')
// @ts-expect-error secret is @omit
synced('User', { select: { secret: true } })

void [title, createdAt, name, duration, isPublic, camera]
