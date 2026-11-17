// Type-level checks, compiled by `npm run typecheck`. Nothing here runs.
import { ShapeStream, type ShapeStreamOptions } from '@electric-sql/client'
import { createCollection } from '@tanstack/db'
import { electricCollectionOptions } from '@tanstack/electric-db-collection'
import { createElectricClient, mergeShapeRows } from '../../src/client/index.js'
import { schema } from '../fixtures/generated/schema.js'

const electric = createElectricClient(schema, { url: 'http://localhost/api/electric' })

// --- the options of a part fit Electric's ShapeStream and TanStack DB's Electric collection
const [team] = electric.shapeOptions('User', { select: { name: true } })
const opts: ShapeStreamOptions<Date> = team.options
new ShapeStream<TeamRow>(team.options)
createCollection(electricCollectionOptions({ id: 'team', getKey: (row: TeamRow) => row.id, shapeOptions: team.options }))

// --- row type of the root part follows the schema and the selection
type TeamRow = NonNullable<typeof team.options.__row>
const row: TeamRow = { id: 'u1', name: 'A' }
// @ts-expect-error email is not selected
row.email

const [tasks] = electric.shapeOptions('Task', { where: { projectId: 'p1' } })
type TaskRow = NonNullable<typeof tasks.options.__row>
const t: TaskRow = { id: 't', projectId: 'p', title: 'x', createdAt: new Date() }

// @ts-expect-error secret is @omit
electric.shapeOptions('User', { select: { secret: true } })
// @ts-expect-error projects is a relation
electric.shapeOptions('User', { select: { projects: true } })

// --- polymorphic models
// the root part of a sub model holds its own fields; inherited ones come from the base parts
const photoParts = electric.shapeOptions('Photo')
type PhotoRoot = NonNullable<(typeof photoParts)[0]['options']['__row']>
const photoRoot: PhotoRoot = { id: 'p', camera: 'x' }
// @ts-expect-error width is stored in Image, not in Photo
photoRoot.width

// merged rows have everything
const photos = mergeShapeRows(photoParts, [])
const photo = photos[0]!
const width: number = photo.width
const isPublic: boolean = photo.public

// a base model's merged rows carry the sub models' fields as optional
const assets = mergeShapeRows(electric.shapeOptions('Asset'), [])
const asset = assets[0]!
const ownerId: string = asset.ownerId
const duration: number | undefined = asset.duration
const camera: string | undefined = asset.camera
// @ts-expect-error duration is only there for videos
const always: number = asset.duration

// fields of sub models can be selected on the base model
electric.shapeOptions('Asset', { select: { public: true, duration: true, camera: true } })

void [opts, t, width, isPublic, ownerId, duration, camera, always]
