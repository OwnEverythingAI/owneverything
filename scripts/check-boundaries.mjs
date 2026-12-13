import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const ALLOWED_EMAIL_PORT_PROVIDER_FILES = new Map([
  ["modules/support/src/agentmail.ts", "EmailOutboundPort"],
  ["modules/broadcasts/src/resend-bulk.ts", "EmailBulkPort"],
]);

const FORBIDDEN_EMAIL_PORT_IDENTIFIERS = new Set([
  "EmailOutboundPort",
  "EmailBulkPort",
]);

const FORBIDDEN_EMAIL_PORT_KEYS = new Set(["email.outbound", "email.bulk"]);

const FORBIDDEN_CLOUD_ENV_KEYS = new Set([
  "OWNEVERYTHING_CLOUD",
  "CLOUD",
  "CLOUD_MODE",
]);

const FORBIDDEN_CLOUD_FLAG_IDENTIFIERS = new Set([
  "cloud",
  "isCloud",
  "cloudMode",
  "isCloudMode",
  "isCloudDeployment",
  "cloudEnabled",
]);

function normalizeRelPath(relPath) {
  return relPath.split(sep).join("/");
}

function isTestFile(relPath) {
  return /\.(test|spec)\.tsx?$/.test(relPath);
}

function collectModuleFiles(rootDir) {
  const modulesDir = join(rootDir, "modules");
  const files = [];
  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name === "drizzle" ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
        const rel = normalizeRelPath(relative(rootDir, full));
        if (!isTestFile(rel)) files.push({ full, rel });
      }
    }
  }
  if (statSync(modulesDir, { throwIfNoEntry: false })?.isDirectory()) {
    walk(modulesDir);
  }
  return files.sort((a, b) => a.rel.localeCompare(b.rel));
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

export function checkSourceText(relPath, sourceText) {
  const normalized = normalizeRelPath(relPath);
  const violations = [];
  const kind = normalized.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    normalized,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  const allowedProviderPort = ALLOWED_EMAIL_PORT_PROVIDER_FILES.get(normalized);
  const isAllowedProvider = Boolean(allowedProviderPort);

  const executionTargetCloudVars = new Set();
  const envAliases = new Set();
  const emailPortAliases = new Set();
  const emailPortKeyAliases = new Set();

  function unwrapExpression(node) {
    let cur = node;
    while (
      cur &&
      (ts.isParenthesizedExpression(cur) ||
        ts.isAsExpression(cur) ||
        ts.isTypeAssertionExpression(cur) ||
        ts.isNonNullExpression(cur) ||
        ts.isSatisfiesExpression(cur))
    ) {
      cur = cur.expression;
    }
    return cur;
  }

  function isEnvObjectText(text) {
    return (
      text === "process.env" ||
      text === 'process["env"]' ||
      text === "process['env']" ||
      text === "env" ||
      text.endsWith(".env") ||
      envAliases.has(text)
    );
  }

  function isEmailPortExpr(node) {
    const cur = unwrapExpression(node);
    if (!cur) return false;
    if (
      ts.isIdentifier(cur) &&
      (FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(cur.text) ||
        emailPortAliases.has(cur.text))
    ) {
      return true;
    }
    if (
      ts.isPropertyAccessExpression(cur) &&
      FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(cur.name.text)
    ) {
      return true;
    }
    if (
      ts.isElementAccessExpression(cur) &&
      cur.argumentExpression &&
      (ts.isStringLiteral(cur.argumentExpression) ||
        ts.isNoSubstitutionTemplateLiteral(cur.argumentExpression)) &&
      FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(cur.argumentExpression.text)
    ) {
      return true;
    }
    return false;
  }

  function collectAliases(node) {
    if (ts.isImportDeclaration(node)) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          const importedName = (el.propertyName ?? el.name).text;
          if (FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(importedName)) {
            emailPortAliases.add(el.name.text);
          }
        }
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const initNode = unwrapExpression(node.initializer);
      const initText = initNode.getText(sourceFile).trim();
      if (/\bexecutionTarget\b/.test(initText)) {
        executionTargetCloudVars.add(node.name.text);
      }
      if (isEnvObjectText(initText)) {
        envAliases.add(node.name.text);
      }
      if (isEmailPortExpr(initNode)) {
        emailPortAliases.add(node.name.text);
      }
      if (
        (ts.isStringLiteral(initNode) ||
          ts.isNoSubstitutionTemplateLiteral(initNode)) &&
        FORBIDDEN_EMAIL_PORT_KEYS.has(initNode.text)
      ) {
        emailPortKeyAliases.add(node.name.text);
      }
    }
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      const prop = node.propertyName
        ? ts.isIdentifier(node.propertyName)
          ? node.propertyName.text
          : null
        : node.name.text;
      if (prop && FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(prop)) {
        emailPortAliases.add(node.name.text);
      }
    }
    ts.forEachChild(node, collectAliases);
  }
  collectAliases(sourceFile);

  function addViolation(node, rule, message) {
    violations.push({
      file: normalized,
      line: lineOf(sourceFile, node),
      rule,
      message,
    });
  }

  function hasForbiddenCloudFlag(expr) {
    let found = false;
    function visitExpr(node) {
      if (found) return;
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        return;
      }
      if (
        ts.isIdentifier(node) &&
        FORBIDDEN_CLOUD_FLAG_IDENTIFIERS.has(node.text) &&
        !executionTargetCloudVars.has(node.text)
      ) {
        found = true;
        return;
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        FORBIDDEN_CLOUD_FLAG_IDENTIFIERS.has(node.name.text)
      ) {
        found = true;
        return;
      }
      ts.forEachChild(node, visitExpr);
    }
    visitExpr(expr);
    return found;
  }

  function forbiddenEmailPortFromArg(arg) {
    const cur = unwrapExpression(arg);
    if (!cur) return null;
    if (
      ts.isIdentifier(cur) &&
      (FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(cur.text) ||
        emailPortAliases.has(cur.text) ||
        emailPortKeyAliases.has(cur.text))
    ) {
      return cur.text;
    }
    if (
      (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) &&
      FORBIDDEN_EMAIL_PORT_KEYS.has(cur.text)
    ) {
      return cur.text;
    }
    if (
      ts.isPropertyAccessExpression(cur) &&
      FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(cur.name.text)
    ) {
      return cur.name.text;
    }
    if (
      ts.isElementAccessExpression(cur) &&
      cur.argumentExpression &&
      (ts.isStringLiteral(cur.argumentExpression) ||
        ts.isNoSubstitutionTemplateLiteral(cur.argumentExpression)) &&
      FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(cur.argumentExpression.text)
    ) {
      return cur.argumentExpression.text;
    }
    return null;
  }

  function visit(node) {
    // 1. Check module imports
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (
        spec === "@owneverything/cloud" ||
        spec.startsWith("@owneverything/cloud/")
      ) {
        addViolation(
          node,
          "apache-cloud-guard",
          `Modules must not import @owneverything/cloud (${spec})`,
        );
      }
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          const importedName = (el.propertyName ?? el.name).text;
          if (FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(importedName) && !isAllowedProvider) {
            addViolation(
              el,
              "email-chokepoint",
              `Modules must not import ${importedName} outside core (use @owneverything/core email chokepoint helpers)`,
            );
          }
        }
      }
    }

    // 2. Check dynamic import("@owneverything/cloud") or ports.get(...)
    if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const spec = node.arguments[0].text;
        if (spec === "@owneverything/cloud" || spec.startsWith("@owneverything/cloud/")) {
          addViolation(
            node,
            "apache-cloud-guard",
            `Modules must not dynamically import @owneverything/cloud (${spec})`,
          );
        }
      }

      // Check ports.get(EmailOutboundPort) / ports.get(c.EmailOutboundPort) / ports.get(EmailBulkPort)
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "get" &&
        node.arguments.length >= 1
      ) {
        const portName = forbiddenEmailPortFromArg(node.arguments[0]);
        if (portName) {
          addViolation(
            node,
            "email-chokepoint",
            `Modules must not resolve ${portName} via .get(...); route sends through @owneverything/core chokepoint`,
          );
        }
      }
    }

    // 2b. Check namespace/dynamic property or destructuring access to EmailOutboundPort / EmailBulkPort
    if (!isAllowedProvider) {
      if (
        ts.isPropertyAccessExpression(node) &&
        FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(node.name.text)
      ) {
        addViolation(
          node,
          "email-chokepoint",
          `Modules must not reference ${node.name.text} outside core (use @owneverything/core email chokepoint helpers)`,
        );
      } else if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        (ts.isStringLiteral(node.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) &&
        FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(node.argumentExpression.text)
      ) {
        addViolation(
          node,
          "email-chokepoint",
          `Modules must not reference ${node.argumentExpression.text} outside core (use @owneverything/core email chokepoint helpers)`,
        );
      } else if (ts.isBindingElement(node)) {
        const boundName = node.propertyName
          ? ts.isIdentifier(node.propertyName)
            ? node.propertyName.text
            : null
          : ts.isIdentifier(node.name)
            ? node.name.text
            : null;
        if (boundName && FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(boundName)) {
          addViolation(
            node,
            "email-chokepoint",
            `Modules must not destructure ${boundName} outside core (use @owneverything/core email chokepoint helpers)`,
          );
        }
      }
    }

    // 2c. Even inside allowlisted provider files (e.g. agentmail.ts, resend-bulk.ts),
    // disallow referencing any other email port, port aliases, or anything other than
    // import / <Port>.key / ports.provide(..., <Port>, ...)
    if (isAllowedProvider && allowedProviderPort) {
      if (
        ts.isIdentifier(node) &&
        FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(node.text) &&
        node.text !== allowedProviderPort
      ) {
        addViolation(
          node,
          "email-chokepoint",
          `Allowlisted provider file must not reference ${node.text}`,
        );
      }
      if (
        ts.isIdentifier(node) &&
        emailPortAliases.has(node.text) &&
        !FORBIDDEN_EMAIL_PORT_IDENTIFIERS.has(node.text)
      ) {
        addViolation(
          node,
          "email-chokepoint",
          `Allowlisted provider file must not alias email port as ${node.text}`,
        );
      }
      if (ts.isIdentifier(node) && node.text === allowedProviderPort) {
        const parent = node.parent;
        const isImport = ts.isImportSpecifier(parent);
        const isKeyAccess =
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.name.text === "key";
        const isProvideCallArg =
          ts.isCallExpression(parent) &&
          ts.isPropertyAccessExpression(parent.expression) &&
          parent.expression.name.text === "provide" &&
          parent.arguments.length >= 2 &&
          parent.arguments[1] === node;
        if (!isImport && !isKeyAccess && !isProvideCallArg) {
          addViolation(
            node,
            "email-chokepoint",
            `Allowlisted provider file may only use ${allowedProviderPort} in ports.provide(..., ${allowedProviderPort}, ...) or .key`,
          );
        }
      }
    }

    // 3. Check raw port key string literals outside allowlisted providers
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      FORBIDDEN_EMAIL_PORT_KEYS.has(node.text) &&
      !isAllowedProvider
    ) {
      addViolation(
        node,
        "email-chokepoint",
        `Modules must not reference port key "${node.text}" directly outside core`,
      );
    }

    // 4. Check process.env / env / envAliases for Cloud env keys
    if (ts.isPropertyAccessExpression(node) && FORBIDDEN_CLOUD_ENV_KEYS.has(node.name.text)) {
      const targetText = node.expression.getText(sourceFile).trim();
      if (isEnvObjectText(targetText)) {
        addViolation(
          node,
          "apache-cloud-guard",
          `Modules must not check Cloud environment variable ${node.name.text}`,
        );
      }
    }
    if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      (ts.isStringLiteral(node.argumentExpression) ||
        ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) &&
      FORBIDDEN_CLOUD_ENV_KEYS.has(node.argumentExpression.text)
    ) {
      const targetText = node.expression.getText(sourceFile).trim();
      if (isEnvObjectText(targetText)) {
        addViolation(
          node,
          "apache-cloud-guard",
          `Modules must not check Cloud environment variable ${node.argumentExpression.text}`,
        );
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isEnvObjectText(node.initializer.getText(sourceFile).trim())
    ) {
      for (const el of node.name.elements) {
        const key = el.propertyName
          ? ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : null
          : ts.isIdentifier(el.name)
            ? el.name.text
            : null;
        if (key && FORBIDDEN_CLOUD_ENV_KEYS.has(key)) {
          addViolation(
            el,
            "apache-cloud-guard",
            `Modules must not check Cloud environment variable ${key}`,
          );
        }
      }
    }

    // 5. Check Cloud-only runtime branch flags in conditionals & logical short-circuits
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      const cond = ts.isIfStatement(node) ? node.expression : node.condition;
      if (hasForbiddenCloudFlag(cond)) {
        addViolation(
          cond,
          "apache-cloud-guard",
          "Modules must not branch on Cloud-only runtime flags",
        );
      }
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      if (hasForbiddenCloudFlag(node.left) || hasForbiddenCloudFlag(node.right)) {
        addViolation(
          node,
          "apache-cloud-guard",
          "Modules must not branch on Cloud-only runtime flags",
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return violations;
}

export function checkBoundaries(rootDir = process.cwd()) {
  const files = collectModuleFiles(rootDir);
  const violations = [];
  for (const file of files) {
    const text = readFileSync(file.full, "utf8");
    violations.push(...checkSourceText(file.rel, text));
  }
  return {
    checkedFiles: files.length,
    ok: violations.length === 0,
    violations,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkBoundaries(process.cwd());
  if (!result.ok) {
    console.error("Boundary check failed:");
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
    }
    process.exit(1);
  }
  console.log(
    `✔ module boundaries clean (${result.checkedFiles} module files checked)`,
  );
}
