import { ShapeStream, type ShapeStreamOptions } from '@electric-sql/client'
import { createElectricClient } from '../../src/client/index.js'
import { schema } from '../fixtures/generated/schema.js'

const electric = createElectricClient(schema, { url: 'http://localhost/api/electric' })

const team = electric.shapeOptions('User', { select: { name: true } })
const opts: ShapeStreamOptions<Date> = team
new ShapeStream<TeamRow>(team)

// row types
type TeamRow = NonNullable<typeof team.__row>
const row: TeamRow = { id: 'u1', name: 'A' }
// @ts-expect-error email is not selected
row.email

const tasks = electric.shapeOptions('Task', { where: { projectId: 'p1' } })
type TaskRow = NonNullable<typeof tasks.__row>
const t: TaskRow = { id: 't', projectId: 'p', title: 'x', createdAt: new Date() }
// @ts-expect-error secret is @omit
electric.shapeOptions('User', { select: { secret: true } })
// @ts-expect-error projects is a relation
electric.shapeOptions('User', { select: { projects: true } })
void opts; void t
