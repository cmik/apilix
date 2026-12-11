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
  // the other extension fields (run presets...) travel too; `schemas` holds only the ones this collection uses
  const { schemas: _registry, ...otherExt } = col.apilix ?? {};
  const apilix = used.length > 0 || Object.keys(otherExt).length > 0
    ? { ...otherExt, ...(used.length > 0 ? { schemas: used } : {}) }
    : undefined;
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
    ...(apilix ? { apilix } : {}),
  };
}
