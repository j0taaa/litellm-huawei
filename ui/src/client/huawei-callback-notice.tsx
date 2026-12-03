import type { HuaweiCallbackStatus } from "../shared/types";

export function HuaweiCallbackNotice({ status }: { status: HuaweiCallbackStatus }) {
  return (
    <div className="callback-notice" role="status">
      {status === "inactive" ? "The Huawei callback is off." : "The Huawei callback could not be verified."}
      {" "}Prompt policies, skills, token quotas, access schedules, automatic web search, image extraction and Huawei catalog pricing require it.{" "}
      <a href="https://litellm.hwctools.site/#enable-full-features" target="_blank" rel="noreferrer">Enable full features</a>
    </div>
  );
}
