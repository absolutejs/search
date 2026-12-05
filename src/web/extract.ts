import { Value } from "@sinclair/typebox/value";
import type { Static, TSchema } from "@sinclair/typebox";
import {
  readWebpage,
  type ReadWebpageOptions,
  type WebReadResult,
} from "./index";

/** The model call that fills the schema from the page. Search does not pick a
 * model: the host supplies one (for example through @absolutejs/ai). */
export type WebExtractor = (input: {
  instructions?: string;
  schema: TSchema;
  text: string;
  title: string | null;
  url: string;
  signal: AbortSignal;
}) => Promise<unknown>;
export type ExtractWebpageOptions<Schema extends TSchema> =
  ReadWebpageOptions & {
    schema: Schema;
    extract: WebExtractor;
    instructions?: string;
  };
export type ExtractWebpageResult<Data> =
  | { status: "ok"; data: Data; page: WebReadResult }
  | {
      status: "error";
      error: { code: string; message: string };
      page: WebReadResult;
      /** The extractor's answer when it did not match the schema. */
      received?: unknown;
    };

/** Read a page and return the data a schema asks for, checked against it. */
export const extractWebpage = async <Schema extends TSchema>(
  options: ExtractWebpageOptions<Schema>,
): Promise<ExtractWebpageResult<Static<Schema>>> => {
  const { schema, extract, instructions, ...read } = options;
  const signal = read.signal ?? AbortSignal.timeout(90000);
  const page = await readWebpage({
    ...read,
    maxChars: read.maxChars ?? 100000,
    signal,
  });
  if (page.status === "error" || !page.text)
    return {
      error: page.error ?? {
        code: "empty_page",
        message: "The page had no readable text to extract from.",
      },
      page,
      status: "error",
    };
  const received = await extract({
    instructions,
    schema,
    signal,
    text: page.fullText ?? page.text,
    title: page.title,
    url: page.finalUrl,
  });
  if (!Value.Check(schema, received))
    return {
      error: {
        code: "schema_mismatch",
        message:
          [...Value.Errors(schema, received)]
            .slice(0, 5)
            .map((error) => `${error.path || "/"}: ${error.message}`)
            .join("; ") || "The extracted data did not match the schema.",
      },
      page,
      received,
      status: "error",
    };
  return { data: received, page, status: "ok" };
};
