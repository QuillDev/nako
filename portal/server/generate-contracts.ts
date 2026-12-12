import { z } from "zod";
import * as schemas from "./contracts.ts";

const output = new URL("../../clients/core/contracts.rs", import.meta.url);
const contracts = Object.entries(schemas).toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
const names = new Map<unknown, string>(contracts.map(([name, schema]) => [schema, name]));
const defaults = new Set<z.ZodType>([schemas.Live, schemas.OpenSession, schemas.SessionRow, schemas.ChatGroup]);

function variant(value: string) {
  if (!/^[a-z][a-z0-9]*(?:[. _-][a-z][a-z0-9]*)*$/.test(value)) throw Error(`Unsupported variant: ${value}`);
  return value.split(/[. _-]/).map(word => word[0]!.toUpperCase() + word.slice(1)).join("");
}

// Serde consumes the outer discriminator before decoding the nested enum.
const outerTags = new Map<z.ZodType, string>();
for (const [, schema] of contracts) {
  if (!(schema instanceof z.ZodDiscriminatedUnion)) continue;
  for (const option of schema.options) {
    if (option instanceof z.ZodDiscriminatedUnion) {
      if (outerTags.has(option)) throw Error("A nested union must have one outer tag");
      outerTags.set(option, schema.def.discriminator);
    }
  }
}

function checkShape(schema: unknown, field = false) {
  if (!(schema instanceof z.ZodType)) throw Error("Expected a Zod schema");
  if (schema instanceof z.ZodObject && schema.def.catchall) throw Error("Unsupported object key policy");
  if (schema instanceof z.ZodString && schema.format) throw Error(`Unsupported string format: ${schema.format}`);
  const checks = schema.def.checks ?? [];
  if (field && schema instanceof z.ZodString && schema.minLength === 1 && checks.length === 1) return;
  if (checks.length || (!field && schema instanceof z.ZodNumber && schema.format === "safeint")) {
    throw Error("Unsupported constraint. Add a matching Rust decoder first.");
  }
}

function rustType(schema: unknown, field = false): string {
  checkShape(schema, field);
  const name = names.get(schema);
  if (name) return name;
  if (schema instanceof z.ZodArray) return `Vec<${rustType(schema.element)}>`;
  if (schema instanceof z.ZodRecord && schema.keyType instanceof z.ZodString) {
    checkShape(schema.keyType);
    return `std::collections::HashMap<String, ${rustType(schema.valueType)}>`;
  }
  if (schema instanceof z.ZodString) return "String";
  if (schema instanceof z.ZodBoolean) return "bool";
  if (schema instanceof z.ZodNumber) {
    if (schema.format === "safeint") return "i64";
    if (schema.format === "uint32") return "u32";
    if (!schema.format) return "f64";
  }
  if (schema instanceof z.ZodLiteral && schema.value === true) return "True";
  throw Error(`Unsupported field, export nested objects and enums by name: ${String(schema)}`);
}

function fieldType(key: string, schema: unknown, attrs: string[]) {
  const optional = schema instanceof z.ZodOptional;
  if (optional) checkShape(schema);
  const inner = optional ? schema.unwrap() : schema;
  const nullable = inner instanceof z.ZodNullable;
  if (nullable) checkShape(inner);
  const value = nullable ? inner.unwrap() : inner;
  let type = rustType(value, true);
  // Serde's Option alone accepts both null and missing. Preserve the distinction on input.
  let decoder = "";
  if (value instanceof z.ZodNumber && value.format === "safeint") decoder = "integer";
  if (value instanceof z.ZodString && value.minLength === 1) decoder = "nonempty";
  if (nullable && decoder === "integer") throw Error(`Unsupported nullable integer: ${key}`);
  if (optional) {
    attrs.push("default", 'skip_serializing_if = "Option::is_none"');
    if (!nullable) decoder = decoder ? `optional_${decoder}` : "present";
    else if (decoder) decoder = `nullable_${decoder}`;
  } else if (nullable) {
    decoder = decoder ? `nullable_${decoder}` : "required";
  }
  if (optional || nullable) type = `Option<${type}>`;
  if (decoder) attrs.push(`deserialize_with = "${decoder}"`);
  return type;
}

function fields(object: z.ZodObject, tag?: string, outer?: string) {
  checkShape(object);
  const lines: string[] = [];
  const indent = tag ? "        " : "    ";
  for (const [key, schema] of Object.entries(object.shape)) {
    if (key === tag || key === outer) continue;
    if (!/^[a-z][a-zA-Z0-9_]*$/.test(key)) throw Error(`Unsupported key: ${key}`);
    const field = key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`);
    const attrs = field === key ? [] : [`rename = "${key}"`];
    const type = fieldType(key, schema, attrs);
    if (attrs.length) lines.push(`${indent}#[serde(${attrs.join(", ")})]`);
    lines.push(`${indent}${tag ? "" : "pub "}${field === "type" ? "r#type" : field}: ${type},`);
  }
  return lines.join("\n");
}

function literal(object: z.ZodObject, key: string): string {
  const tag = object.shape[key];
  if (!(tag instanceof z.ZodLiteral) || typeof tag.value !== "string") throw Error(`Expected string discriminator ${key}`);
  checkShape(tag);
  return tag.value;
}

function declaration([name, schema]: typeof contracts[number]) {
  checkShape(schema);
  const derives = ["Clone", "Debug", "Deserialize", "Serialize", "PartialEq"];
  if (schema instanceof z.ZodEnum) {
    const variants = schema.options.map(v => `    #[serde(rename = "${v}")]\n    ${variant(v)},`);
    const enumSource = `#[derive(${derives.join(", ")}, Copy, Eq)]\npub enum ${name} {\n${variants.join("\n")}\n}`;
    if (schema !== schemas.ToolState && schema !== schemas.ChatStatus && schema !== schemas.GroupStatus) return enumSource;
    const arms = schema.options.map(v => `            Self::${variant(v)} => "${v}",`);
    return `${enumSource}

impl ${name} {
    pub fn as_str(self) -> &'static str {
        match self {
${arms.join("\n")}
        }
    }
}`;
  }
  if (schema instanceof z.ZodObject) {
    if (defaults.has(schema)) derives.push("Default");
    if (schema === schemas.ChatGroup) derives.push("Eq");
    return `#[derive(${derives.join(", ")})]\npub struct ${name} {\n${fields(schema)}\n}`;
  }
  if (!(schema instanceof z.ZodDiscriminatedUnion)) throw Error(`Unsupported contract: ${name}`);
  const tag = schema.def.discriminator;
  const variants = schema.options.map((option: unknown) => {
    if (option instanceof z.ZodDiscriminatedUnion) {
      const tags = new Set(option.options.map((v: unknown) => {
        if (!(v instanceof z.ZodObject)) throw Error(`Unsupported nested union: ${name}`);
        return literal(v, tag);
      }));
      const [value] = tags;
      if (tags.size !== 1 || !value || !names.has(option)) throw Error(`Ambiguous nested union: ${name}`);
      return `    #[serde(rename = "${value}")]\n    ${variant(value)}(${rustType(option)}),`;
    }
    if (!(option instanceof z.ZodObject)) throw Error(`Expected object variant: ${name}`);
    const value = literal(option, tag);
    const body = fields(option, tag, outerTags.get(schema));
    return `    #[serde(rename = "${value}")]\n    ${variant(value)}${body ? ` {\n${body}\n    }` : ""},`;
  });
  return `#[derive(${derives.join(", ")})]\n#[serde(tag = "${tag}")]\npub enum ${name} {\n${variants.join("\n")}\n}`;
}

const header = `// Generated from portal/server/contracts.ts by bun run contracts. Do not edit.
use crate::wire::*;
use serde::{Deserialize, Serialize};`;

const source = [header, ...contracts.map(contract => {
  try {
    return declaration(contract);
  } catch (error) {
    throw Error(`Cannot generate ${contract[0]}`, { cause: error });
  }
})].join("\n\n") + "\n";
if (process.argv.includes("--check")) {
  if (!await Bun.file(output).exists() || await Bun.file(output).text() !== source) {
    throw Error("Rune contracts are stale. Run bun run contracts from the repo root and commit the output.");
  }
} else {
  await Bun.write(output, source);
}
