// Electron 렌더러 설정 유틸: 설정은 메인 프로세스(settings.json)에 저장
export type ViewMode = 'original' | 'fit-height' | 'fit-width' | 'auto';

export async function loadAllSettings(): Promise<Record<string, any>> {
  try {
    return (await window.api.getSettings()) || {};
  } catch {
    return {};
  }
}

export function saveSetting<T>(key: string, value: T): T {
  window.api?.setSetting(key, value).catch(() => {
    window.dispatchEvent(new Event('settings-write-failed'));
  });
  return value;
}

/** 레거시 동기 로더 (settings 로드 전 초기값용) */
export function loadSetting<T>(_key: string, fallback: T): T {
  return fallback;
}
