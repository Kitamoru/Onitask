// lib/shared/schemaValidation.ts
// Валидация аргументов инструмента по объявленной inputSchema.
//
// Цель — не «ещё одна проверка», а единый источник истины о том, какие
// аргументы инструмент принимает: схема объявляется в tools/list, и ровно
// по ней аргументы проверяются ДО вызова домена. Расхождение между схемой
// и поведением домена — это баг, который теперь виден сразу.
//
// Поддерживается подмножество JSON Schema, которое реально объявляется в
// MCP-инструментах: type, enum, required, properties, items, maxLength,
// minLength, maximum, minimum, maxItems, minItems, additionalProperties:false.

export interface SchemaIssue {
  /** Путь до значения: `$.limit`, `$.attachments[0].filename`. */
  path: string;
  message: string;
}

type Schema = Record<string, unknown>;

function typeOfValue(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

function matchesType(type: string, value: unknown): boolean {
  if (type === 'number') return typeof value === 'number';
  if (type === 'integer') {
    return typeof value === 'number' && Number.isInteger(value);
  }
  return type === typeOfValue(value);
}

/**
 * Проверить значение по схеме. Возвращает список проблем; пустой массив
 * означает, что значение схеме соответствует.
 */
export function validateAgainstSchema(
  schema: Schema | undefined | null,
  value: unknown,
  path = '$'
): SchemaIssue[] {
  if (!schema || typeof schema !== 'object') return [];
  const issues: SchemaIssue[] = [];

  const types = Array.isArray(schema.type)
    ? (schema.type as string[])
    : typeof schema.type === 'string'
      ? [schema.type as string]
      : [];

  if (types.length > 0) {
    const actual = typeOfValue(value);
    if (!types.some((type) => matchesType(type, value))) {
      issues.push({
        path,
        message: `ожидался тип ${types.join('|')}, получено ${actual}`,
      });
      // Тип не совпал — дальнейшие проверки длины/границ бессмысленны.
      return issues;
    }
  }

  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum as unknown[];
    if (!allowed.some((item) => item === value)) {
      issues.push({
        path,
        message: `значение не входит в enum [${allowed
          .map((item) => JSON.stringify(item))
          .join(', ')}]`,
      });
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      issues.push({
        path,
        message: `длина ${value.length} превышает максимум ${schema.maxLength}`,
      });
    }
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      issues.push({
        path,
        message: `длина ${value.length} меньше минимума ${schema.minLength}`,
      });
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      issues.push({
        path,
        message: `значение ${value} больше максимума ${schema.maximum}`,
      });
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      issues.push({
        path,
        message: `значение ${value} меньше минимума ${schema.minimum}`,
      });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      issues.push({
        path,
        message: `элементов ${value.length} больше максимума ${schema.maxItems}`,
      });
    }
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      issues.push({
        path,
        message: `элементов ${value.length} меньше минимума ${schema.minItems}`,
      });
    }
    const items = schema.items as Schema | undefined;
    if (items && typeof items === 'object') {
      value.forEach((item, index) => {
        issues.push(
          ...validateAgainstSchema(items, item, `${path}[${index}]`)
        );
      });
    }
  }

  const isPlainObject =
    typeof value === 'object' && value !== null && !Array.isArray(value);

  if (isPlainObject) {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    const required = Array.isArray(schema.required)
      ? (schema.required as string[])
      : [];

    for (const key of required) {
      if (!(key in record) || record[key] === undefined) {
        issues.push({ path: `${path}.${key}`, message: 'обязательный аргумент отсутствует' });
      }
    }

    for (const [key, sub] of Object.entries(properties)) {
      if (key in record && record[key] !== undefined) {
        issues.push(
          ...validateAgainstSchema(sub, record[key], `${path}.${key}`)
        );
      }
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) {
          issues.push({
            path: `${path}.${key}`,
            message: 'лишний аргумент не объявлен в схеме',
          });
        }
      }
    }
  }

  return issues;
}

/**
 * Проверить аргументы инструмента по его inputSchema.
 * Аргументы без схемы считаются корректными (схемы нет — проверять нечего).
 */
export function validateToolArguments(
  schema: Schema | undefined | null,
  args: unknown
): SchemaIssue[] {
  if (!schema) return [];
  return validateAgainstSchema(schema, args, '$');
}
