import { describe, expect, it } from "vitest";
import { UidAllocator, shortUid, type EditorCount } from "../src/core/uid.js";

describe("shortUid", () => {
  it("reproduz ids reais do design (formato de 3 dígitos dos apps antigos)", () => {
    // AAW = 0*52² + 0*52 + 22 → contador 22, sem sufixo de editor
    expect(shortUid(22, "-1")).toBe("AAW");
    expect(shortUid(23, "-1")).toBe("AAX");
  });

  it("reproduz ids reais do design (formato de 5 dígitos com offset)", () => {
    // bTGbC foi medido no export real: contador 10.000.798
    expect(shortUid(10000798, "-1")).toBe("bTGbC");
  });

  it("acrescenta o sufixo do editor_id (ids de 6+ caracteres)", () => {
    // bTHLB0 do export real: base52 + editor_id "0"
    const id = shortUid(10000799, "0");
    expect(id.endsWith("0")).toBe(true);
    expect(id).toHaveLength(6);
  });

  it("usa 10 dígitos na faixa alta", () => {
    const id = shortUid(175478784, "-1");
    expect(id).toHaveLength(10);
  });
});

describe("UidAllocator", () => {
  const make = (start: number) => {
    const counts: number[] = [];
    const allocator = new UidAllocator(
      async (): Promise<EditorCount> => ({ idCounter: start, editorId: "7" }),
      async (count) => {
        counts.push(count);
        return count;
      },
      "test-browser",
    );
    return { allocator, counts };
  };

  it("reserva lote de 6, pula os 3 primeiros e confirma no servidor", async () => {
    const { allocator, counts } = make(100);
    const ids = await allocator.take(2);
    // o editor usa +4 e +5 do lote (pula +1..+3)
    expect(ids).toEqual([shortUid(104, "7"), shortUid(105, "7")]);
    expect(counts).toEqual([106]);
    expect(allocator.reservedCount()).toBe(106);
  });

  it("consome o lote antes de reservar outro", async () => {
    const { allocator, counts } = make(100);
    const ids = await allocator.take(3);
    expect(ids).toEqual([shortUid(104, "7"), shortUid(105, "7"), shortUid(106, "7")]);
    expect(counts).toEqual([106]);
    const more = await allocator.take(1);
    // novo lote a partir do contador já reservado (106): usa 110
    expect(more).toEqual([shortUid(110, "7")]);
    expect(counts).toEqual([106, 112]);
  });

  it("adota contador maior do servidor e descarta o lote local", async () => {
    const allocator = new UidAllocator(
      async () => ({ idCounter: 100, editorId: "7" }),
      async () => 200, // outro cliente reservou além do nosso lote
    );
    // o primeiro take já cai no contador adotado (200): usa 204
    const ids = await allocator.take(1);
    expect(ids).toEqual([shortUid(204, "7")]);
    const next = await allocator.take(1);
    // o lote adotado continua: próximo id é 205
    expect(next).toEqual([shortUid(205, "7")]);
  });
});
