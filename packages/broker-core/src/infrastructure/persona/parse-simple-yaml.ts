function parseScalar(value: string): string | boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  return value.replace(/^["']|["']$/g, "");
}

export function parseSimpleYaml(source: string): Record<string, unknown> {
  const lines = source.split("\n");
  const root: Record<string, unknown> = {};
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    i++;
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const topMatch = line.match(/^([a-zA-Z0-9_]+):\s*(.*)$/);
    if (!topMatch) continue;
    const key = topMatch[1]!;
    const rest = topMatch[2] ?? "";

    if (rest === "|") {
      const block: string[] = [];
      while (i < lines.length) {
        const next = lines[i] ?? "";
        if (/^[a-zA-Z0-9_]+:/.test(next)) break;
        if (next.startsWith("  ")) block.push(next.slice(2));
        else if (next.trim() === "") block.push("");
        i++;
      }
      root[key] = block.join("\n").replace(/\n$/, "");
      continue;
    }

    if (rest === "") {
      const child = lines[i] ?? "";
      if (child.startsWith("  - ")) {
        const items: string[] = [];
        while (i < lines.length && (lines[i] ?? "").startsWith("  - ")) {
          items.push((lines[i] ?? "").slice(4).trim());
          i++;
        }
        root[key] = items;
        continue;
      }
      if (/^  [a-zA-Z0-9_]+:/.test(child)) {
        const obj: Record<string, unknown> = {};
        while (i < lines.length && /^  [a-zA-Z0-9_]+:/.test(lines[i] ?? "")) {
          const nested = (lines[i] ?? "").match(/^  ([a-zA-Z0-9_]+):\s*(.*)$/);
          i++;
          if (nested) obj[nested[1]!] = parseScalar(nested[2] ?? "");
        }
        root[key] = obj;
        continue;
      }
      root[key] = "";
      continue;
    }

    root[key] = parseScalar(rest);
  }

  return root;
}
