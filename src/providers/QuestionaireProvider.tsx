import { useBindings } from "@opentui/keymap/react";
import { createContext, useContext, useState } from "react";
import { useTheme } from "../hooks/useThemeMode";
import { orchestrator } from "../tools/harness-orchestrator";

export type Question = {
  question: string;
  options: string[];
  answer: string;
};

export type QuestionnaireContextValue = {
  questions: Question[];
  currentQuestionIndex: number;
  isOpen: boolean;
  onComplete?: (answers: string[]) => void;
};

export const QuestionnaireContext = createContext<QuestionnaireContextValue | null>(null);

export const useQuestionnaire = () => {
  const context = useContext(QuestionnaireContext);
  if (!context) {
    throw new Error("useQuestionnaire must be used within a QuestionnaireProvider");
  }
  return context;
};

export const Questionnaire = () => {
  const { questions, isOpen, onComplete } = useQuestionnaire();
  const t = useTheme();

  const [currentQIndex, setCurrentQIndex] = useState<number>(0);
  const [selectedOptionIndex, setSelectedOptionIndex] = useState<number>(0);
  // Answers picked so far, by question index. Kept here so earlier answers are not
  // lost between picks (the `questions` prop never changes while the user answers).
  const [answers, setAnswers] = useState<string[]>([]);

  const currentQuestion = questions[currentQIndex];
  const options = currentQuestion?.options ?? [];

  useBindings(
    () => ({
      priority: 3,
      enabled: isOpen,
      commands: [
        {
          name: "move_up",
          run() {
            setSelectedOptionIndex((prev) => Math.max(0, prev - 1));
          },
        },
        {
          name: "move_down",
          run() {
            setSelectedOptionIndex((prev) => Math.max(0, Math.min(options.length - 1, prev + 1)));
          },
        },
        {
          name: "select_option",
          run() {
            const chosenOption = options[selectedOptionIndex];
            if (chosenOption === undefined) return;

            const nextAnswers = [...answers];
            nextAnswers[currentQIndex] = chosenOption;
            setAnswers(nextAnswers);

            if (currentQIndex < questions.length - 1) {
              // Next question; reset the highlighted option.
              setCurrentQIndex((prev) => prev + 1);
              setSelectedOptionIndex(0);
              return;
            }

            // Last question: hand over every answer. Do NOT ignore here: ignoring wipes the
            // questions and answers, so the agent would never receive them.

            onComplete?.(nextAnswers);
          },
        },
        {
          name: "close",
          run() {
            // Dismiss: drop all pending questions, then close the UI.
            orchestrator.ignoreQuestions();
          },
        },
      ],
      bindings: [
        { key: "up", cmd: "move_up" },
        { key: "down", cmd: "move_down" },
        { key: "space", cmd: "select_option" },
        { key: "return", cmd: "select_option" },
        { key: "ctrl+x", cmd: "close" },
      ],
    }),
    // Everything the handlers read must be here, or they run with stale values.
    [isOpen, currentQIndex, selectedOptionIndex, options, questions, answers, onComplete],
  );

  if (!isOpen) return null;

  return (
    <box width="100%" paddingX={2} paddingBottom={1}>
      <box
        border
        borderColor={t.line}
        backgroundColor={t.surface}
        flexDirection="column"
        width="100%"
      >
        <box flexDirection="row" justifyContent="space-between" paddingX={1}>
          <text fg={t.inkMuted}>Question {currentQIndex + 1} of {questions.length}</text>
          <text fg={t.inkFaint}>↑↓ navigate · Enter/Space select · Ctrl+X dismiss</text>
        </box>

        <box flexDirection="column" paddingX={1} paddingY={1} gap={1}>
          <text fg={t.inkStrong}>{currentQuestion?.question}</text>

          <box flexDirection="column">
            {options.length === 0 && (
              <text fg={t.inkFaint}>No options available. Hit Ctrl+X to dismiss.</text>
            )}
            {options.map((option, index) => {
              const isSelected = index === selectedOptionIndex;
              return (
                <box
                  key={`${index}-${option}`}
                  flexDirection="row"
                  alignItems="center"
                  paddingX={1}
                  backgroundColor={isSelected ? t.surfaceRaised : "transparent"}
                >
                  <text fg={isSelected ? t.codeInk : t.ink}>
                    {isSelected ? "› " : "  "}
                    {option}
                  </text>
                </box>
              );
            })}
          </box>
        </box>

        <box paddingX={1} border={["top"]} borderColor={t.line}>
          <text fg={t.inkFaint}>Answer to continue the agent turn.</text>
        </box>
      </box>
    </box>
  );
};
export default Questionnaire;
