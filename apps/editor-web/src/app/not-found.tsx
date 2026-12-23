import Link from "next/link";
import { GateMarks, GateScreen } from "niho-docs-ui/shell/gate";
import { GateFrame } from "@/components/GateFrame";

/** 別の人のページ・存在しない id・不正な id のどれにも同じ画面を出す（どれなのかを文でも見分けられないようにする）。 */
export default function NotFound() {
  return (
    <GateFrame>
      <GateScreen visual={<GateMarks marks={["editor"]} />} title="ページが見つかりません">
        <p>URL が違うか、このアカウントでは見られないページです。</p>
        <div className="es-gate-acts">
          <Link className="es-gate-btn es-gate-btn--outline" href="/">
            ページの一覧へ
          </Link>
        </div>
      </GateScreen>
    </GateFrame>
  );
}
