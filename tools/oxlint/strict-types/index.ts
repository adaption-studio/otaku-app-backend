import { defineRule, eslintCompatPlugin } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

const SUPPRESSION_PATTERN = /@(?:ts-ignore|ts-expect-error|ts-nocheck)\b|(?:oxlint|eslint)-disable\b/u;

const noAnyRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow the `any` type keyword everywhere in the codebase.",
    },
    messages: {
      forbiddenAny:
        "The `any` type is forbidden. Model the exact domain type and decode untrusted data at its I/O boundary.",
    },
  },
  createOnce(context) {
    return {
      TSAnyKeyword(node: ESTree.TSAnyKeyword) {
        context.report({ node, messageId: "forbiddenAny" });
      },
    };
  },
});

const noUnknownRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow the `unknown` type keyword everywhere in the codebase.",
    },
    messages: {
      forbiddenUnknown:
        "The `unknown` type is forbidden. Decode untrusted data at the I/O boundary with a schema and pass concrete domain types.",
    },
  },
  createOnce(context) {
    return {
      TSUnknownKeyword(node: ESTree.TSUnknownKeyword) {
        context.report({ node, messageId: "forbiddenUnknown" });
      },
    };
  },
});

const noTypeAssertionsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow TypeScript `as` and angle-bracket `<T>` type assertions.",
    },
    messages: {
      forbiddenAssertion:
        "Type assertions (`as` / `<T>`) are forbidden. Use `satisfies` for literal verification or parse external values with a boundary schema.",
    },
  },
  createOnce(context) {
    return {
      TSAsExpression(node: ESTree.TSAsExpression) {
        context.report({ node, messageId: "forbiddenAssertion" });
      },
      TSTypeAssertion(node: ESTree.TSTypeAssertion) {
        context.report({ node, messageId: "forbiddenAssertion" });
      },
    };
  },
});

const noNonNullAssertionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow postfix `!` non-null assertions.",
    },
    messages: {
      forbiddenNonNull:
        "Non-null assertions (`!`) are forbidden. Narrow optional values explicitly or return a typed `Result` / `Option`.",
    },
  },
  createOnce(context) {
    return {
      TSNonNullExpression(node: ESTree.TSNonNullExpression) {
        context.report({ node, messageId: "forbiddenNonNull" });
      },
    };
  },
});

const noEmptyObjectOrFunctionBagRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow `{}` empty type literals and untyped `Function` references.",
    },
    messages: {
      forbiddenEmptyObject:
        "Empty object type `{}` matches almost any non-nullish value. Declare an explicit domain interface or record schema.",
      forbiddenFunctionType:
        "The broad `Function` type is forbidden. Declare an explicit call signature `(arg: T) => R`.",
    },
  },
  createOnce(context) {
    return {
      TSTypeLiteral(node: ESTree.TSTypeLiteral) {
        if (node.members.length === 0) {
          context.report({ node, messageId: "forbiddenEmptyObject" });
        }
      },
      TSTypeReference(node: ESTree.TSTypeReference) {
        if (node.typeName.type === "Identifier" && node.typeName.name === "Function") {
          context.report({ node, messageId: "forbiddenFunctionType" });
        }
      },
    };
  },
});

const noSuppressionDirectivesRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow TypeScript and linter suppression directives.",
    },
    messages: {
      forbiddenDirective:
        "Compiler and linter suppression comments (`@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `oxlint-disable`) are forbidden. Fix the underlying type or design defect.",
    },
  },
  createOnce(context) {
    return {
      Program(programNode: ESTree.Program) {
        const comments = context.sourceCode.getAllComments();

        for (const comment of comments) {
          if (SUPPRESSION_PATTERN.test(comment.value)) {
            context.report({
              node: programNode,
              loc: comment.loc,
              messageId: "forbiddenDirective",
            });
          }
        }
      },
    };
  },
});

const strictTypesPlugin = eslintCompatPlugin({
  meta: { name: "strict-types" },
  rules: {
    "no-any": noAnyRule,
    "no-unknown": noUnknownRule,
    "no-type-assertions": noTypeAssertionsRule,
    "no-non-null-assertion": noNonNullAssertionRule,
    "no-empty-object-or-function-bag": noEmptyObjectOrFunctionBagRule,
    "no-suppression-directives": noSuppressionDirectivesRule,
  },
});

export default strictTypesPlugin;
