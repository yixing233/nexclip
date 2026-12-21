// IPC 封装:OCR 引擎管理相关命令与事件
import { invoke } from "@tauri-apps/api/core";

export interface EngineInfo {
  id: string;
  name: string;
  description: string;
  version: string;
  downloadBytes: number | null;
  installed: boolean;
  builtIn: boolean;
  supported: boolean;
  licenseUrl: string | null;
  projectUrl: string | null;
}

export interface DownloadProgress {
  engineId: string;
  status: "downloading" | "installing" | "ready" | "error" | "cancelled";
  downloaded: number;
  total: number | null;
  error: string | null;
}

export async function ocrEnginesList(): Promise<EngineInfo[]> {
  return invoke<EngineInfo[]>("ocr_engines_list");
}

export async function ocrEngineDownload(engineId: string): Promise<void> {
  await invoke("ocr_engine_download", { engineId });
}

export async function ocrEngineCancelDownload(engineId: string): Promise<void> {
  await invoke("ocr_engine_cancel_download", { engineId });
}

export function ocrEngineDownloadState(): Promise<DownloadProgress | null> {
  return invoke<DownloadProgress | null>("ocr_engine_download_state");
}

export async function ocrEngineRemove(engineId: string): Promise<void> {
  await invoke("ocr_engine_remove", { engineId });
}
