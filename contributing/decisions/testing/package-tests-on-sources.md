# Package tests on the sources

The tests in `tests/` import the package by its name, `withagent`, and the test configuration resolves the name to `src/`, such as `paths` of `tests/tsconfig.json` for the type check:

```json
{
  "compilerOptions": {
    "paths": {
      "withagent": ["../src"],
      "withagent/testing": ["../src/testing.ts"]
    }
  }
}
```

So the tests see only what the entry points export and run without a build.
The package test, `tests/package/consumer.package-test.ts`, which the `test:package` script runs after the build, checks the packed package instead.
It installs the package in a consumer project and runs that project on Node.js and Bun.
For each entry point, it emits the declarations of a consumer module in a separate TypeScript program and type-checks them with the pinned and the minimum TypeScript.
publint and attw of the build check `package.json` and the resolution of the declarations.

The alternatives:

- All tests of `tests/` on the built package through its real `exports` would check the consumer view without a test of its own.
  But they would need a fresh build before every run, and without one the name resolves to a stale `dist`.
