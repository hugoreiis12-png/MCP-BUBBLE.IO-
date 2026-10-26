/**
 * Geração de ids de nós do design — o mesmo algoritmo do editor.
 *
 * Fonte: bundle do editor (`lib-browser/lang/uids.js` + `short_uid`), medido em
 * 2026-10-25 contra o editor real (app `comprover`, branch `version-test`).
 *
 * O id de um nó novo é `short_uid(contador, editor_id)`:
 * - contador vem do servidor (`/appeditor/check_count`), avançado em lotes de
 *   6 com os 3 primeiros reservados (o editor usa `+4..+6` do lote);
 * - `editor_id` é por `browser_id` — cada cliente do editor ganha um sufixo
 *   próprio, então a bridge nunca colide com o editor humano;
 * - a codificação é base52 (A-Za-z) com offsets por faixa, o que explica os
 *   formatos vistos no design: `AAW` (3 dígitos, apps antigos), `bTGbC`
 *   (5 dígitos, faixa do offset) e `bTHLB0` (5 dígitos + sufixo do editor).
 *
 * Verificação contra o app real: `bTGbC` → contador 10.000.798; o `uid_counter`
 * do export era 10.017.510 (avançou depois) — bate.
 */

/** Alfabeto do editor: 52 letras, sem dígitos. */
export const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE_52 = 52n;
/** Abaixo disso o id tem 3 dígitos (formato dos apps antigos). */
const THREE_DIGIT_MAX = 70304n;
/** Abaixo disso o id tem 5 dígitos, com offset que empurra o 1º dígito para `a`..`y`. */
const FIVE_DIGIT_MAX = 175478784n;
const FIVE_DIGIT_OFFSET = 190102016n;
/** Faixa de 10 dígitos (contadores altos). */
const TEN_DIGIT_OFFSET = 0x1edcf7bcf280000n;
const MAX_SHORT_UID = 100000000000000n; // 1e14

/** Tamanho do lote que o editor reserva por vez. */
export const UID_BATCH_SIZE = 6;
/** Primeiros `N` do lote que o editor não usa. */
const SKIPPED_PORTION_OF_BATCH_SIZE = 3;

/** Porta exata de `short_uid` do editor. */
export function shortUid(counter: number | bigint, editorId: string | number | undefined): string {
  let c = BigInt(counter);
  let digits: number;
  if (c < THREE_DIGIT_MAX) digits = 3;
  else if (c < FIVE_DIGIT_MAX) {
    digits = 5;
    c += FIVE_DIGIT_OFFSET;
  } else if (c < MAX_SHORT_UID) {
    digits = 10;
    c += TEN_DIGIT_OFFSET;
  } else {
    // Acima do teto o editor usa UUID longo; hoje nenhum app chega lá.
    throw new Error(`Contador de uid acima do teto do short_uid (${c}) — o editor usaria UUID longo.`);
  }
  const result = new Array<string>(digits);
  for (let i = digits - 1; i >= 0; i--) {
    result[i] = ALPHABET.charAt(Number(c % BASE_52));
    c /= BASE_52;
  }
  const suffix = String(editorId) === "-1" || editorId === undefined ? "" : String(editorId);
  return result.join("") + suffix;
}

export interface EditorCount {
  /** Contador global do app no servidor. */
  idCounter: number;
  /** Sufixo deste cliente (por browser_id). */
  editorId: string;
}

/** Estado local do alocador (por processo da bridge). */
interface AllocatorState {
  editorId: string;
  /** Lote disponível, em ordem de uso (o editor faz `.pop()` do fim). */
  batch: number[];
  /** Contador já comunicado ao servidor (o topo do que reservamos). */
  reserved: number;
}

/**
 * Aloca ids de nó do design pelo mesmo protocolo do editor:
 * `check_count` → reserva lote → ids `+4..+6` → `set_count` confirma.
 *
 * O `browser_id` é fixo por processo (`bubble-bridge` + pid): o servidor dá um
 * `editor_id` próprio por browser_id, então os ids da bridge carregam sufixo
 * distinto dos do editor humano — sem colisão mesmo editando ao mesmo tempo.
 */
export class UidAllocator {
  private state?: AllocatorState;

  constructor(
    private readonly checkCount: (browserId: string) => Promise<EditorCount>,
    private readonly setCount: (count: number) => Promise<number | undefined>,
    private readonly browserId: string = `bubble-bridge-${process.pid}`,
  ) {}

  /**
   * Próximos `n` ids de nó, na ordem em que devem ser usados.
   * Confirma o contador no servidor (o editor faz o mesmo a cada lote).
   * Depois de retornar, `reservedCount()` devolve o contador reservado —
   * é o valor que a escrita deve carregar na entrada `id_counter`.
   */
  async take(n: number): Promise<string[]> {
    if (n < 1) return [];
    if (!this.state) {
      const first = await this.checkCount(this.browserId);
      this.state = { editorId: first.editorId, batch: [], reserved: first.idCounter };
    }
    const ids: string[] = [];
    while (ids.length < n) {
      if (this.state.batch.length === 0) {
        const start = this.state.reserved;
        const nextReserved = start + UID_BATCH_SIZE;
        // O editor pula os 3 primeiros do lote (+1..+3) e usa +4..+6.
        this.state.batch = Array.from(
          { length: UID_BATCH_SIZE - SKIPPED_PORTION_OF_BATCH_SIZE },
          (_, i) => start + i + 1 + SKIPPED_PORTION_OF_BATCH_SIZE,
        ).reverse();
        this.state.reserved = nextReserved;
        const authoritative = await this.setCount(nextReserved);
        if (authoritative !== undefined && authoritative > this.state.reserved) {
          // O servidor está à frente (outro cliente reservou mais): adota e
          // descarta o lote local — os ids já sortidos não são reusados.
          this.state.reserved = authoritative;
          this.state.batch = [];
          continue;
        }
      }
      const counter = this.state.batch.pop()!;
      ids.push(shortUid(counter, this.state.editorId));
    }
    return ids;
  }

  /** Contador reservado no servidor após o último `take` (para a entrada `id_counter`). */
  reservedCount(): number | undefined {
    return this.state?.reserved;
  }
}
