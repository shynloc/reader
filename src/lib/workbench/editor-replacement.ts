import {isolateHistory} from '@codemirror/commands';
import type {EditorState,TransactionSpec} from '@codemirror/state';
/** The proposal must still match the editor, and undo must restore this exact draft. */
export function isolatedAIReplacement(state:EditorState,expected:string,next:string):TransactionSpec|null{
  if(state.doc.toString()!==expected)return null;
  return {changes:{from:0,to:state.doc.length,insert:next},annotations:isolateHistory.of('full'),userEvent:'input.ai'};
}
