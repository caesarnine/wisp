import { useEffect, useState } from "react";
import { useStore } from "../store";
import type { BlobAttachment } from "../types";

export function useBlobImage(node: string, image?: BlobAttachment | null) {
  const { transport } = useStore();
  const hash = image?.blob_hash,
    mime = image?.mime;
  const [tick, setTick] = useState(0);
  const key = [node, hash, mime, tick].join(":");
  const [result, setResult] = useState<{ key: string; url?: string; error?: string }>();

  useEffect(() => {
    if (!hash) return;
    let live = true;
    let acquired: string | undefined;
    void transport
      .resolveBlobUrl(hash, node, mime)
      .then((url) => {
        if (!live) return transport.releaseBlobUrl?.(url);
        acquired = url;
        setResult({ key, url });
      })
      .catch(() => {
        if (live) setResult({ key, error: "Couldn’t fetch this image from the host." });
      });
    return () => {
      live = false;
      if (acquired) transport.releaseBlobUrl?.(acquired);
    };
  }, [transport, key, node, hash, mime]);

  return {
    ...(result?.key === key ? result : {}),
    failed: () => setResult({ key, error: "Couldn’t display this image." }),
    retry: () => setTick((t) => t + 1),
  };
}
