import type { AppCollection, ResponseSchema } from '../types';
import { schemasUsedByItems } from './responseSchemas';
import { approveCollection } from './scriptQuarantine';

/**
 * Postman Collection v2.1 export of an Apilix collection. Apilix-only data rides in `apilix`
 * extension fields (ignored by Postman): request links live in `item[].request.apilix`, the schemas
 * those links (transitively) use in the top-level `apilix.schemas`.
 */
export function buildPostmanExport(source: AppCollection, schemas: ResponseSchema[] = []) {
  // the file holds the scripts as they are; whoever imports it reviews them again
  const col = approveCollection(source);
  const used = schemasUsedByItems(col.item, schemas, col.event);
  return {
    info: {
      name: col.info.name,
      description: col.info.description,
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
      _postman_id: col._id,
    },
    item: col.item,
    auth: col.auth,
    event: col.event,
    variable: col.variable,
    ...(used.length > 0 ? { apilix: { ...(col.apilix ?? {}), schemas: used } } : {}),
  };
}
