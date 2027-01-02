/**
 * Type of the answers that match a JSON Schema, as far as the type of the schema tells it, and `unknown` beyond that.
 * It reads `type`, `properties`, `required`, `items`, `enum`, `const`, and `anyOf`; the other keywords can only narrow the answers further.
 */
export type SchemaOutput<Schema> = Schema extends
  | { readonly const: infer Value }
  | { readonly enum: readonly (infer Value)[] }
  ? Value
  : Schema extends { readonly anyOf: readonly (infer Option)[] }
    ? SchemaOutput<Option>
    : Schema extends { readonly type: (infer Name) | readonly (infer Name)[] }
      ? TypeOutput<Schema, Name>
      : unknown

/** A name that is known only as a `string` gives `unknown`. */
type TypeOutput<Schema, Name> = Name extends keyof TypeOutputs<Schema>
  ? TypeOutputs<Schema>[Name]
  : unknown

/** Types of the answers by the values of `type`. */
interface TypeOutputs<Schema> {
  object: ObjectOutput<Schema>
  array: ArrayOutput<Schema>
  string: string
  number: number
  integer: number
  boolean: boolean
  null: null
}

type ArrayOutput<Schema> = "prefixItems" extends keyof Schema
  ? unknown[] // `items` does not describe the elements that `prefixItems` does.
  : Schema extends { readonly items: infer Items }
    ? SchemaOutput<Items>[]
    : unknown[]

type ObjectOutput<Schema> = Schema extends { readonly properties: infer Properties }
  ? [OpenName<keyof Properties>] extends [never]
    ? PropertyOutputs<Properties, Schema extends { readonly required: infer List } ? List : []>
    : { [name: string]: unknown } // The schemas of a dictionary do not apply to the names that it lacks.
  : { [name: string]: unknown }

/** Keeps the names that stand for any number of properties, such as `string` and `ui.${string}`. */
type OpenName<Name extends PropertyKey> = Name extends unknown
  ? {} extends Record<Name, 1>
    ? Name
    : never
  : never

type PropertyOutputs<Properties, List> = Flatten<
  {
    -readonly [Name in keyof Properties as RequiredName<Name, List>]: SchemaOutput<Properties[Name]>
  } & {
    -readonly [Name in keyof Properties as Exclude<Name, RequiredName<Name, List>>]?: SchemaOutput<
      Properties[Name]
    >
  }
>

/** Gives the name if the list certainly has it: an element of the type `"a" | "b"`, or a list that is not a tuple, makes neither name required. */
type RequiredName<Name, List> = [List] extends [readonly [infer Element, ...infer Rest]]
  ? [Element] extends [Name]
    ? Name
    : RequiredName<Name, Rest>
  : never

/** Shows an intersection as one object in editors. */
type Flatten<Type> = { [Name in keyof Type]: Type[Name] }
