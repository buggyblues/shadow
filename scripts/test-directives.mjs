import ts from 'typescript'

// An isolated Playwright suite can declare fixture requirements at file scope.
// A missing test, an exclusive test, or an unconditional skip must still fail.
function fixtureGate(node, source) {
  if (
    !ts.isExpressionStatement(node.parent) ||
    !ts.isSourceFile(node.parent.parent) ||
    node.expression.getText(source) !== 'test.skip' ||
    node.arguments.length !== 2
  )
    return false
  const [condition, description] = node.arguments
  if (!ts.isStringLiteral(description) || !description.text.trim()) return false
  const flags = condition.getText(source).split(/\s*\|\|\s*/)
  return (
    flags.includes("process.env.SHADOW_TEST_BROWSER !== '1'") &&
    flags.every((flag) =>
      /^(?:!process\.env\.SHADOW_TEST_[A-Z_]+|!SHADOW_TEST_(?:DESKTOP_APP|ELECTRON)|process\.env\.SHADOW_TEST_[A-Z_]+ !== '1')$/.test(
        flag,
      ),
    )
  )
}

export function testDirectives(file, content) {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
  const blocked = []
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)
          ? callee.argumentExpression.text
          : ''
      if (
        method === 'only' ||
        (method === 'skip' && !(file.startsWith('apps/web/e2e/') && fixtureGate(node, source)))
      )
        blocked.push({
          method,
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return blocked
}
