/** Reads the public API from the sources, to compare it with the README. */
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Types and their members, as an application sees them. */
export class PublicApi {
  private readonly checker: ts.TypeChecker;
  private readonly exported: ReadonlyMap<string, ts.Symbol>;

  constructor(entry = 'src/index.ts') {
    const { config } = ts.readConfigFile(`${ROOT}tsconfig.json`, (path) =>
      ts.sys.readFile(path),
    ) as {
      config: unknown;
    };
    const { options } = ts.parseJsonConfigFileContent(config, ts.sys, ROOT);
    const program = ts.createProgram([`${ROOT}${entry}`], options);
    this.checker = program.getTypeChecker();
    const source = program.getSourceFile(`${ROOT}${entry}`.replaceAll('\\', '/'));
    const module = source && this.checker.getSymbolAtLocation(source);
    if (!module) throw new Error(`Cannot read ${entry}`);
    this.exported = new Map(
      this.checker
        .getExportsOfModule(module)
        .map((symbol) => [
          symbol.name,
          symbol.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol,
        ]),
    );
  }

  get names(): string[] {
    return [...this.exported.keys()];
  }

  /** Name and type of every public member, without inherited and internal ones. */
  members(name: string): Map<string, string> {
    const symbol = this.exported.get(name);
    if (!symbol) throw new Error(`${name} is not exported`);
    const type = this.checker.getDeclaredTypeOfSymbol(symbol);
    const flags = (ts.TypeFormatFlags.NoTruncation |
      ts.TypeFormatFlags.UseSingleQuotesForStringLiteralType) as ts.TypeFormatFlags;
    return new Map(
      this.checker
        .getPropertiesOfType(type)
        .filter((member) => isPublic(member))
        .map((member) => {
          const memberType = this.checker.getTypeOfSymbol(member);
          const shown = this.checker.typeToString(memberType, undefined, flags);
          return [member.name, shown.replace(/^(.*) \| undefined$/, '$1')];
        }),
    );
  }
}

function isPublic(member: ts.Symbol): boolean {
  const declarations = member.declarations ?? [];
  if (member.name.startsWith('__')) return false;
  return declarations.every((declaration) => {
    const flags = ts.getCombinedModifierFlags(declaration);
    const isHidden = Boolean(flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected));
    const isInternal = ts
      .getJSDocTags(declaration)
      .some(({ tagName }) => tagName.text === 'internal');
    const isOurs = !declaration.getSourceFile().fileName.includes('/node_modules/');
    return !isHidden && !isInternal && isOurs;
  });
}
