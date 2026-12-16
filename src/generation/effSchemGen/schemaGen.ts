/* Copyright (c) Fortanix, Inc.
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 */

import { dedent } from 'ts-dedent';
import { type OpenAPIV3_1 as OpenApi } from 'openapi-types';
import { type OpenApiSchemaId, type OpenApiSchema } from '../../util/openapi.ts';

import * as GenSpec from '../generationSpec.ts';
import { isObjectSchema, schemaIdFromRef } from '../../analysis/GraphAnalyzer.ts';
import { type GenResult, GenResultUtil } from './genUtil.ts';


const id = GenResultUtil.encodeIdentifier;

export type Context = {
  schemas: Record<string, OpenApiSchema>,
  hooks: GenSpec.GenerationHooks,
  isSchemaIdBefore: (schemaId: OpenApiSchemaId) => boolean,
};

export const generateForUnknownSchema = (ctx: Context, schema: OpenApi.NonArraySchemaObject): GenResult => {
  return {
    code: `S.Unknown`,
    refs: [],
    comments: GenResultUtil.commentsFromSchemaObject(schema),
  };
};

export const generateForNullSchema = (ctx: Context, schema: OpenApi.NonArraySchemaObject): GenResult => {
  return {
    code: `S.Null`,
    refs: [],
    comments: GenResultUtil.commentsFromSchemaObject(schema),
  };
};

export const generateForStringSchema = (ctx: Context, schema: OpenApi.NonArraySchemaObject): GenResult => {
  let refs: GenResult['refs'] = [];
  const code = ((): string => {
    if (Array.isArray(schema.enum)) {
      if (!schema.enum.every(value => typeof value === 'string' || typeof value === 'number')) {
        throw new TypeError(`Unknown enum value, expected string array: ${JSON.stringify(schema.enum)}`);
      }
      return dedent`S.Literals([
        ${schema.enum.map((value: string | number) => JSON.stringify(String(value)) + ',').join('\n')}
      ])`;
    }

    let baseSchema = `S.String`;
    switch (schema.format) {
      case 'uuid': baseSchema = `S.String.check(S.isUUID())`; break;
      //case 'date': baseSchema = `S.Date`; // FIXME: validate lack of time component
      case 'date-time': baseSchema = `S.DateFromString`; break;
      // FIXME: using `S.Base64` will result in `Uint8Array` rather than strings, which will break some downstream
      // consumers.
      //case 'byte': baseSchema = `S.Base64`; break;
    }
    
    let pipe: Array<string> = [baseSchema];
    
    // Note: no built-in validator for emails, see https://github.com/effect-ts/effect/tree/main/packages/schema#email
    if (schema.format === 'email') { pipe.push(`S.check(S.isPattern(/.+@.+/))`); }
    
    if (typeof schema.pattern === 'string') {
      pipe.push(`S.check(S.isPattern(new RegExp(${JSON.stringify(schema.pattern)})))`);
    }
    
    if (typeof schema.minLength === 'number') { pipe.push(`S.check(S.isMinLength(${schema.minLength}))`); }
    if (typeof schema.maxLength === 'number') { pipe.push(`S.check(S.isMaxLength(${schema.maxLength}))`); }
    
    // Run hook
    const hookResult = ctx.hooks.generateStringType?.(schema) ?? null;
    if (hookResult !== null) {
      refs = GenResultUtil.combineRefs(refs, hookResult.refs);
      pipe = [hookResult.code];
    }
    
    //if (schema.nullable) { pipe.push(`S.NullOr`); }
    
    return GenResultUtil.generatePipe(pipe);
  })();
  return {
    code,
    refs,
    comments: GenResultUtil.commentsFromSchemaObject(schema),
  };
};

export const generateForNumberSchema = (
  ctx: Context,
  schema: OpenApi.NonArraySchemaObject,
): GenResult => {
  let refs: GenResult['refs'] = [];
  const code = ((): string => {
    if (Array.isArray(schema.enum)) {
      if (!schema.enum.every(value => typeof value === 'number')) {
        throw new TypeError(`Unknown enum value, expected number array: ${JSON.stringify(schema.enum)}`);
      }
      return dedent`S.Literals([
        ${schema.enum.map((value: number) => JSON.stringify(value) + ',').join('\n')}
      ])`;
    }
    
    let baseSchema = `S.Number`;
    switch (schema.format) {
      //case 'date': baseSchema = `S.Date`; break; // FIXME: validate lack of time component
      case 'date-time': baseSchema = `S.DateFromMillis`; break;
    }
    
    let pipe: Array<string> = [baseSchema];
    if (schema.type === 'integer') { pipe.push(`S.check(S.isInt())`); }
    
    // Run hook
    const hookResult = ctx.hooks.generateNumberType?.(schema) ?? null;
    if (hookResult !== null) {
      refs = GenResultUtil.combineRefs(refs, hookResult.refs);
      pipe = [hookResult.code];
    }
    
    if (typeof schema.minimum === 'number') { pipe.push(`S.check(S.isGreaterThanOrEqualTo(${schema.minimum}))`); }
    if (typeof schema.maximum === 'number') { pipe.push(`S.check(S.isLessThanOrEqualTo(${schema.maximum}))`); }
    if (typeof schema.exclusiveMinimum === 'number') { pipe.push(`S.check(S.isGreaterThan(${schema.exclusiveMinimum}))`); }
    if (typeof schema.exclusiveMaximum === 'number') { pipe.push(`S.check(S.isLessThan(${schema.exclusiveMaximum}))`); }
    //if (schema.nullable) { pipe.push(`S.NullOr`); }
    
    return GenResultUtil.generatePipe(pipe);
  })();
  return {
    code,
    refs,
    comments: GenResultUtil.commentsFromSchemaObject(schema),
  };
};

export const generateForBooleanSchema = (ctx: Context, schema: OpenApi.NonArraySchemaObject): GenResult => {
  const code = ((): string => {
    if (Array.isArray(schema.enum)) { throw new Error(`Boolean enum currently not supported`); }
    
    let code = `S.Boolean`;
    //if (schema.nullable) { code = `S.NullOr(${code})`; }
    return code;
  })();
  return {
    code,
    refs: [],
    comments: GenResultUtil.commentsFromSchemaObject(schema),
  };
};

// Format a property name as valid JS identifier, to be used in a JS object literal
const propertyNameAsIdentifier = (propertyName: string): string => {
  if (!(/^[a-zA-Z$_][a-zA-Z0-9$_]*$/g.test(propertyName))) {
    return `'${propertyName.replaceAll(/'/g, '\\\'')}'`;
  }

  return propertyName;
};

export const generateFieldsForObjectSchema = (ctx: Context, schema: OpenApi.NonArraySchemaObject): GenResult => {
  const propSchemas: Record<string, OpenApiSchema> = schema.properties ?? {};
  const propsRequired: Set<string> = new Set(schema.required ?? []);
  
  let refs: GenResult['refs'] = [];
  
  const code = Object.entries(propSchemas).map(([propName, propSchema], propIndex) => {
    const propResult = generateForSchema(ctx, propSchema);
    
    // Merge refs
    refs = GenResultUtil.combineRefs(refs, propResult.refs);
    
    const commentsGenerated = GenResultUtil.commentsToCode(propResult.comments);
    let propCode = propResult.code;
    
    // If the prop is optional, mark it as `S.optional()`
    if (!propsRequired.has(propName)) {
      type OptionalParams = { exact?: boolean, default?: string };
      const optionalParams: OptionalParams = {};
      const printOptional = (code: string, optionalParams: OptionalParams): string => {
        if (typeof optionalParams.default !== 'undefined') {
          const defaultSchema = optionalParams.exact ? 'withDecodingDefaultTypeKey' : 'withDecodingDefaultType';
          return `pipe(${code}, S.${defaultSchema}(Effect.sync(() => (${optionalParams.default}))))`;
        }
        return optionalParams.exact ? `S.optionalKey(${code})` : `S.optional(${code})`;
      };
      
      const hasDefault = 'default' in propSchema && typeof propSchema.default !== 'undefined';
      if (hasDefault) {
        optionalParams.default = JSON.stringify(propSchema.default);
      }
      
      if (ctx.hooks.optionalFieldRepresentation === 'nullish') {
        propCode = printOptional(`S.NullOr(${propCode})`, optionalParams);
      } else {
        propCode = printOptional(propCode, optionalParams);
      }
    }
    
    // Handle (custom/hacked in) `x-heading` fields to group certain fields with a heading comment
    const propNeedsSeparator = propIndex > 0 && 'x-heading' in propSchema;
    const propHeading: null | string = 'x-heading' in propSchema ? propSchema['x-heading'] as string : null;
    const propHeadingComment: null | string = propHeading !== null && propHeading.startsWith('//')
      ? propHeading
      : null;
    
    return (propNeedsSeparator ? '\n\n' : '') + dedent`
      ${propHeadingComment ?? ''}${commentsGenerated.commentBlock ? `\n${commentsGenerated.commentBlock}` : ''}
      ${propertyNameAsIdentifier(propName)}: ${propCode}, ${commentsGenerated.commentInline}
    `.trim();
  }).join('\n');
  
  return {
    code,
    refs,
    comments: GenResultUtil.commentsFromSchemaObject(schema),
  };
};
export const generateForObjectSchema = (ctx: Context, schema: OpenApi.NonArraySchemaObject): GenResult => {
  const propSchemas: Record<string, OpenApiSchema> = schema.properties ?? {};
  
  let refs: GenResult['refs'] = [];
  
  const code = ((): string => {
    let code = '';
    if (Object.keys(propSchemas).length === 0) {
      const additionalPropSchema = schema.additionalProperties;
      if (typeof additionalPropSchema === 'undefined') {
        code = `S.Struct({})`;
      } else if (additionalPropSchema === true) {
        code = `S.Record(S.String, S.Unknown)`;
      } else if (additionalPropSchema === false) {
        code = `S.Record(S.Never, S.Never)`;
      } else {
        const additionalPropsResult = generateForSchema(ctx, additionalPropSchema);
        refs = GenResultUtil.combineRefs(refs, additionalPropsResult.refs);
        // TODO: also include the `comments` from `additionalPropsResult`?
        code = `S.Record(S.String, ${additionalPropsResult.code})`;
      }
    } else {
      let indexSignature = '';
      if (typeof schema.additionalProperties !== 'undefined') {
        if (schema.additionalProperties === false) {
          // No equivalent for this on a schema level, requires the consumer to use `onExcessProperty: "error"`
          // https://github.com/Effect-TS/effect/tree/main/packages/schema#strict
        } else if (schema.additionalProperties === true) {
          // No equivalent for this on a schema level, requires the consumer to use `onExcessProperty: "preserve"`
          // https://github.com/Effect-TS/effect/tree/main/packages/schema#passthrough
        } else {
          const additionalPropsResult = generateForSchema(ctx, schema.additionalProperties);
          refs = GenResultUtil.combineRefs(refs, additionalPropsResult.refs);
          
          // https://github.com/Effect-TS/effect/tree/main/packages/schema#index-signatures
          // TODO: also include the `comments` from `additionalPropsResult`?
          indexSignature = `{ key: S.String, value: ${additionalPropsResult.code} }`;
        }
      }
      
      const fieldsGen = generateFieldsForObjectSchema(ctx, schema);
      refs = GenResultUtil.combineRefs(refs, fieldsGen.refs);
      code = dedent`
        S.Struct({\n
          ${fieldsGen.code}
        }${indexSignature ? `, ${indexSignature}` : ''})
      `;
    }
    return code;
  })();
  
  return {
    code,
    refs,
    comments: GenResultUtil.commentsFromSchemaObject(schema),
  };
};

export const generateForArraySchema = (ctx: Context, schema: OpenApi.ArraySchemaObject): GenResult => {
  const itemSchema: OpenApiSchema = schema.items;
  const itemResult = generateForSchema(ctx, itemSchema);
  
  const code = ((): string => {
    let code = `S.Array(${itemResult.code})`;
    if (typeof schema.minLength === 'number') { code = `${code}.check(S.isMinLength(${schema.minLength}))`; }
    if (typeof schema.maxLength === 'number') { code = `${code}.check(S.isMaxLength(${schema.maxLength}))`; }
    //if (schema.nullable) { code = `S.NullOr(${code})`; }
    return code;
  })();
  
  // FIXME: include the comments for `itemSchema` as well?
  return {
    code,
    refs: itemResult.refs,
    comments: GenResultUtil.commentsFromSchemaObject(schema),
  };
};

export const generateForReferenceObject = (ctx: Context, schema: OpenApi.ReferenceObject): GenResult => {
  // FIXME: make this logic customizable (allow a callback to resolve a `$ref` string to a `Ref` instance?)
  const schemaId = schemaIdFromRef(schema.$ref);
  
  // If the referenced schema ID is topologically after the current one, wrap it in `S.suspend` for lazy eval
  const shouldSuspend = !ctx.isSchemaIdBefore(schemaId);
  const code = shouldSuspend
    ? `S.suspend((): S.Codec<_${id(schemaId)}, _${id(schemaId)}Encoded> => ${id(schemaId)})`
    : id(schemaId);
  
  return { code, refs: [`./${schemaId}.ts`], comments: GenResultUtil.initComments() };
};

// Generate the Effect Schema code for the given OpenAPI schema
export const generateForSchema = (ctx: Context, schema: OpenApiSchema): GenResult => {
  const isNonArraySchemaType = (schema: OpenApiSchema): schema is OpenApi.NonArraySchemaObject => {
    return !('$ref' in schema) && (!('type' in schema) || !Array.isArray(schema.type));
  };
  
  if ('$ref' in schema) { // Case: OpenApi.ReferenceObject
    return generateForReferenceObject(ctx, schema);
  } else { // Case: OpenApi.SchemaObject
    if (schema.type === 'array' || 'items' in schema) { // Case: OpenApi.ArraySchemaObject
      return generateForArraySchema(ctx, { items: {}, ...schema } as OpenApi.ArraySchemaObject);
    } else { // Case: OpenApi.NonArraySchemaObject | OpenApi.MixedSchemaObject
      if ('allOf' in schema && typeof schema.allOf !== 'undefined') {
        const schemasHead: undefined | OpenApiSchema = schema.allOf[0];
        if (schemasHead && schema.allOf.length === 1) { // If only one schema, simply generate that schema
          return generateForSchema(ctx, schemasHead);
        }

        const schemaOptions = schema.allOf.map((part) => {
          let resolvedPart = part;
          const visited = new Set<string>();
          while ('$ref' in resolvedPart && !visited.has(resolvedPart.$ref)) {
            visited.add(resolvedPart.$ref);
            const referencedPart = ctx.schemas[schemaIdFromRef(resolvedPart.$ref)];
            if (typeof referencedPart === 'undefined') { break; }
            resolvedPart = referencedPart;
          }

          if ('oneOf' in resolvedPart && typeof resolvedPart.oneOf !== 'undefined') {
            return { options: resolvedPart.oneOf, isUnion: true };
          }
          if ('anyOf' in resolvedPart && typeof resolvedPart.anyOf !== 'undefined') {
            return { options: resolvedPart.anyOf, isUnion: true };
          }
          return { options: [part], isUnion: false };
        });

        if (schemaOptions.some(({ isUnion }) => isUnion)) {
          let combinations: Array<Array<OpenApiSchema>> = [[]];
          for (const { options } of schemaOptions) {
            combinations = combinations.flatMap((combination) =>
              options.map((option) => [...combination, option]),
            );
          }
          if (combinations.length === 0) {
            throw new TypeError(`allOf union must have at least one schema`);
          }

          const results = combinations.map((combination) =>
            generateForSchema(ctx, { allOf: combination }),
          );
          let code: string;
          if (results.length === 1) {
            const result = results[0];
            if (!result) { throw new Error('Expected one generated allOf schema'); }
            code = result.code;
          } else {
            code = dedent`
                S.Union([
                  ${results.map(({ code }) => `${code},`).join('\n')}
                ])
              `;
          }
          return {
            code,
            refs: GenResultUtil.combineRefs(results.flatMap(({ refs }) => refs)),
            comments: GenResultUtil.commentsFromSchemaObject(schema),
          };
        }
        
        // `allOf` supports any type, but Effect Schema does not currently support generic intersections. Thus,
        // currently we only support `allOf` if it consists only of object schemas.
        // Idea: merge `allOf` schema first, e.g. using https://github.com/mokkabonna/json-schema-merge-allof
        const areAllObjects: boolean = schema.allOf.every((schema) => {
          if ('$ref' in schema) {
            return isObjectSchema(ctx.schemas, schema.$ref);
          }

          return isNonArraySchemaType(schema) && schema.type === 'object';
        });

        /*
        if (!areAllObjects) {
          throw new Error(dedent`
            Found \`allOf\` with a non-object schema. Currently only object schemas or unions of object schemas are
            supported.
          `);
        }
        */
        
        const schemas: Array<OpenApiSchema> = schema.allOf
          // Filter out empty schemas
          // XXX this only makes sense when all schemas are objects, would not work if we supported generic `allOf`
          .filter((schema: OpenApiSchema) => {
            if (!isNonArraySchemaType(schema) || schema.type !== 'object') { return true; }
            
            const props = schema.properties ?? {};
            if (Object.keys(props).length === 0 && !schema.additionalProperties) {
              return false;
            } else {
              return true;
            }
          });
        
        if (typeof schemasHead === 'undefined') {
          // An empty `allOf` maps to an empty object because generic intersections are unsupported.
          return generateForObjectSchema(ctx, { type: 'object' }); // Empty `allOf`
        } else if (schemas.length === 1) {
          // Trivial case: only one schema
          return generateForSchema(ctx, schemasHead);
        } else {
          // Experimental: using `...MySchema.fields` to combine struct schemas.
          // Note: this only works when referenced schemas are structs, not unions.
          const schemasResults = schemas.map(schema => {
            const genResult = generateForSchema(ctx, schema);
            if ('$ref' in schema) {
              genResult.code = `...${genResult.code}.fields,`;
            } else if (isNonArraySchemaType(schema)) {
              genResult.code = generateFieldsForObjectSchema(ctx, schema).code;
            }
            return genResult;
          });

          const code = dedent`
            S.Struct({
              ${schemasResults
                .map(({ code, comments }) => {
                  const commentsGenerated = GenResultUtil.commentsToCode(comments);
                  return dedent`
                    ${commentsGenerated.commentBlock}
                    ${commentsGenerated.commentInline}
                    ${code}
                  `.trim();
                })
                .join('\n')
              }
            })
          `;
          
          return {
            code,
            refs: GenResultUtil.combineRefs(schemasResults.flatMap(({ refs }) => refs)),
            comments: GenResultUtil.initComments(),
          };
        }
      } else if ('oneOf' in schema && typeof schema.oneOf !== 'undefined') {
        const schemas: Array<OpenApiSchema> = schema.oneOf;
        const schemasHead: undefined | OpenApiSchema = schemas[0];
        if (typeof schemasHead === 'undefined') {
          throw new TypeError(`oneOf must have at least one schema`);
        } else if (schemas.length === 1) {
          // Trivial case: only one schema
          return generateForSchema(ctx, schemasHead);
        } else {
          const schemasResults: Array<GenResult> = schemas.map(schema => generateForSchema(ctx, schema));
          // Note: `union` doesn't quite cover the semantics of `oneOf`, since `oneOf` must guarantee that exactly
          // one schema matches. However, Effect Schema has no easy built-in mechanism for this.
          const code = dedent`
            S.Union([
              ${schemasResults
                .map(({ code, comments }) => {
                  const commentsGenerated = GenResultUtil.commentsToCode(comments);
                  return dedent`
                    ${commentsGenerated.commentBlock}
                    ${code}, ${commentsGenerated.commentInline}
                  `.trim();
                })
                .join('\n')
              }
            ])
          `;
          return {
            code,
            refs: GenResultUtil.combineRefs(schemasResults.map(({ refs }) => refs).flat()),
            comments: GenResultUtil.commentsFromSchemaObject(schema),
          };
        }
      } else if ('anyOf' in schema && typeof schema.anyOf !== 'undefined') {
        const schemas: Array<OpenApiSchema> = schema.anyOf;
        const schemasHead: undefined | OpenApiSchema = schemas[0];
        if (typeof schemasHead === 'undefined') {
          throw new TypeError(`anyOf must have at least one schema`);
        } else if (schemas.length === 1) {
          // Trivial case: only one schema
          return generateForSchema(ctx, schemasHead);
        } else {
          const schemasResults: Array<GenResult> = schemas.map(schema => generateForSchema(ctx, schema));
          const code = dedent`
            S.Union([
              ${schemasResults
                .map(({ code, comments }) => {
                  const commentsGenerated = GenResultUtil.commentsToCode(comments);
                  return dedent`
                    ${commentsGenerated.commentBlock}
                    ${code}, ${commentsGenerated.commentInline}
                  `.trim();
                })
                .join('\n')
              }
            ])
          `;
          return {
            code,
            refs: GenResultUtil.combineRefs(schemasResults.map(({ refs }) => refs).flat()),
            comments: GenResultUtil.commentsFromSchemaObject(schema),
          };
        }
      }
      
      type SchemaType = 'array' | OpenApi.NonArraySchemaObjectType;
      const type: undefined | OpenApi.NonArraySchemaObjectType | Array<SchemaType> = schema.type;
      
      const hookResult: null | GenResult = ctx.hooks.generateSchema?.(schema) ?? null;
      
      let result: GenResult;
      if (hookResult !== null) {
        result = hookResult;
      } else {
        if (typeof type === 'undefined') {
          result = generateForUnknownSchema(ctx, schema as OpenApi.NonArraySchemaObject); // Any type
        } else if (Array.isArray(type)) {
          // `type` as an array is equivalent to `anyOf` with `type` set to the individual type string
          const schemaAnyOf = { anyOf: type.map(type => ({ ...schema, type })) } as OpenApiSchema;
          result = generateForSchema(ctx, schemaAnyOf);
        } else {
          const schemaNonMixed = schema as OpenApi.NonArraySchemaObject;
          switch (type) {
            case 'null': result = generateForNullSchema(ctx, schemaNonMixed); break;
            case 'string': result = generateForStringSchema(ctx, schemaNonMixed); break;
            case 'number': result = generateForNumberSchema(ctx, schemaNonMixed); break;
            case 'integer': result = generateForNumberSchema(ctx, schemaNonMixed); break;
            case 'boolean': result = generateForBooleanSchema(ctx, schemaNonMixed); break;
            case 'object': result = generateForObjectSchema(ctx, schemaNonMixed); break;
            default: throw new TypeError(`Unsupported type "${type}"`);
          }
        }
      }
      return {
        ...result,
        code: `${result.code}`,
      };
    }
  }
};
