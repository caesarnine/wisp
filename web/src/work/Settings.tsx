import {
  Boxes,
  Bot,
  Timer,
  ChevronRight,
  Command,
  Monitor,
  Moon,
  Search,
  Smartphone,
  Sun,
  Users,
} from "lucide-react";
import { useStore } from "../store";
import { useWork } from "./context";

export function Settings({ mobile = false }: { mobile?: boolean }) {
  const { setConnectModal, setActiveModal, setPaletteOpen, toggleTheme, theme } = useStore();
  const { open } = useWork();
  const close = () => open(null);
  return (
    <div className="w-work-body management-settings">
      {mobile && (
        <>
          <button className="nav-link" onClick={() => setPaletteOpen(true)}>
            <Search size={18} />
            Search everything
          </button>
          <button className="nav-link" onClick={() => open({ kind: "machines" })}>
            <Monitor size={18} />
            Machines
          </button>
          <button className="nav-link" onClick={() => open({ kind: "environments" })}>
            <Boxes size={18} />
            Environments
          </button>
          <button className="nav-link" onClick={() => open({ kind: "automations" })}>
            <Timer size={18} />
            Automations
          </button>
        </>
      )}
      <button
        className="nav-link"
        onClick={() => {
          close();
          setConnectModal({ tab: "agents" });
        }}
      >
        <Bot size={18} />
        Agent setup
        <ChevronRight size={15} />
      </button>
      <button className="nav-link" onClick={() => open({ kind: "lead" })}>
        <Users size={18} />
        Personal Manager
        <ChevronRight size={15} />
      </button>
      <button
        className="nav-link"
        onClick={() => {
          close();
          setConnectModal({ tab: "phone" });
        }}
      >
        <Smartphone size={18} />
        Pair phone & alerts
        <ChevronRight size={15} />
      </button>
      <button className="nav-link" onClick={toggleTheme}>
        {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}Switch to{" "}
        {theme === "dark" ? "light" : "dark"} theme
      </button>
      {!mobile && (
        <button
          className="nav-link"
          onClick={() => {
            close();
            setActiveModal({ kind: "shortcuts" });
          }}
        >
          <Command size={18} />
          Keyboard shortcuts
        </button>
      )}
    </div>
  );
}
