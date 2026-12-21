export const title = 'BrowserSession: cycle de vie, prise de main, approbation PC, geste lie au noeud et veille';

export const colors = {
  observing: 'blue',
  takeover: 'orange',
  control: 'purple',
  paused: 'yellow',
  closed: 'tan',
};

export function group(v) {
  if (v.mode === 'pausing_agent') return 'takeover';
  return v.mode;
}

export function state(v) {
  const tags = [];
  if (v.container === 'frozen') tags.push('conteneur gele');
  else if (v.container === 'closed') tags.push('conteneur ferme');
  if (v.approval) tags.push('approbation PC');
  if (v.lastPublished === 'approval_in_takeover') tags.push('SSE: approbation publiee sous prise de main');
  if (v.lastPublished === 'approval_in_closed') tags.push('SSE: approbation publiee apres fermeture');
  if (v.agentActPc === 'on_page') tags.push('action Bot sur page');
  if (v.inputPc === 'on_page') tags.push('saisie humaine');
  if (v.releaseReadPc === 'on_page') tags.push('relecture apres relache');
  if (v.suspendPc === 'pausing') tags.push('gel en cours');
  else if (v.suspendPc === 'unpausing_claim') tags.push('degel pour prise de main');
  else if (v.suspendPc === 'unpausing_fail') tags.push('degel apres gel non confirme');
  if (v.gesturePc === 'inspecting') tags.push('inspection de la cible');
  else if (v.gesturePc === 'approved') tags.push('jeton approuve');
  else if (v.gesturePc === 'checking') tags.push('derniere verification du noeud');
  else if (v.gesturePc === 'on_page') tags.push('geste du Bot envoye');
  if (v.receipt && v.receipt !== 'none') tags.push(`recu ${v.receipt}`);
  if (!v.deskValid) tags.push('garde du bureau tombee');
  if (v.staleGesture) tags.push('GESTE PERIME ENVOYE');
  if (v.serialActive?.[0] === 'perform' && (v.mode === 'paused' || v.container === 'frozen')) tags.push('CONTENEUR DEGELE PAR UN GESTE');

  const base =
    v.mode === 'observing' ? 'Observation (Bot libre)'
    : v.mode === 'pausing_agent' ? 'Prise de main demandee'
    : v.mode === 'control' ? 'Main humaine active'
    : v.mode === 'paused' ? 'En veille'
    : 'Fermee';

  return tags.length ? `${base} (${tags.join(', ')})` : base;
}

export function step(action, from, to) {
  switch (action) {
    case 'SuspendStart': return 'mise en veille demandee';
    case 'SuspendSerialBegin': return 'Podman commence le gel';
    case 'SuspendPauseOk':
      return to.mode === 'paused' ? 'gel termine (passe en veille)'
        : to.suspendPc === 'unpausing_claim' ? 'gel termine pendant une prise de main (tente le degel)'
        : 'gel termine sur session fermee';
    case 'SuspendPauseFail':
      return to.suspendPc === 'unpausing_fail' ? 'gel non confirme (tente le degel)' : 'gel non confirme sur session fermee';
    case 'SuspendUnpauseForClaimOk': return 'degel reussi pour la prise de main';
    case 'SuspendUnpauseForClaimFail':
      return to.mode === 'paused' ? 'echec du degel (abandonne la prise de main, passe en veille)'
        : 'echec du degel sur session fermee';
    case 'SuspendUnpauseAfterFailDone': return 'degel reussi apres gel non confirme';
    case 'SuspendUnpauseAfterFailLost':
      return to.mode === 'closed' && from.mode !== 'closed' ? 'ni gel ni degel confirmes (la session se ferme)'
        : 'degel non confirme sur session fermee';
    case 'InspectStart': return 'le Bot demande a inspecter la cible';
    case 'InspectSerialBegin':
      return to.gesturePc === 'inspecting' ? 'lecture bornee de la cible'
        : to.gesturePc === 'inspect_unpausing' ? 'reveil de la session pour l inspection'
        : 'inspection refusee (fermee ou prise de main)';
    case 'InspectUnpauseOk':
      return to.gesturePc === 'inspecting' ? 'conteneur degele, lecture de la cible' : 'inspection annulee (session fermee)';
    case 'InspectUnpauseFail': return 'echec du degel pour l inspection';
    case 'InspectFinish': return to.gesturePc === 'proposed' ? 'un seul noeud lie (proposition)' : 'aucune cible sure (rien demande au PC)';
    case 'AskProposal': return to.approval ? 'approbation PC ouverte sur le noeud lie' : 'proposition perimee ou bloquee (rien demande)';
    case 'DecideApprove': return 'la personne approuve : jeton a usage unique';
    case 'ApprovalSettle': return 'approbation PC refusee, expiree ou arretee';
    case 'GestureAbandon': return 'le pont abandonne la proposition ou le jeton';
    case 'PerformStart': return to.gesturePc === 'perform_queued' ? 'geste mis en file' : 'jeton perime (rien envoye)';
    case 'PerformSerialBegin': return to.gesturePc === 'checking' ? 'le pilote relit le noeud' : 'jeton perime a son tour (aucun reveil)';
    case 'PerformGo': return to.gesturePc === 'on_page' ? 'derniere garde passee : geste envoye' : 'derniere garde refuse (rien envoye)';
    case 'PerformNodeGone': return 'le noeud a disparu (rien envoye)';
    case 'PerformFinish': return 'geste termine';
    case 'PageMoves': return from.approval ? 'la page change (approbation perimee)' : 'la page change';
    case 'DeskInvalidates': return 'le tour, l outil ou le fil ne vaut plus';
    case 'ActStart': return 'le Bot planifie une action page';
    case 'ActSerialBegin':
      return to.agentActPc === 'on_page' ? 'le Bot agit sur la page'
        : to.agentActPc === 'unpausing' ? 'le Bot degele la session pour agir'
        : 'action Bot annulee avant la page';
    case 'ActUnpauseOk':
      return to.agentActPc === 'on_page' ? 'conteneur degele, le Bot agit sur la page'
        : 'degel termine mais action Bot annulee (session fermee)';
    case 'ActUnpauseFail': return 'echec du degel pour action Bot';
    case 'ActFinish': return 'action Bot terminee';
    case 'TakeoverStart':
      return from.approval ? 'une personne demande la main (approbation PC refusee avant publication)' : 'une personne demande la main';
    case 'TakeoverWakeStart': return 'une personne reveille la session pour prendre la main';
    case 'TakeoverResumeSerialBegin':
      return to.mode === 'closed' ? 'reveil prise de main annule (session fermee)'
        : to.mode === 'paused' ? 'debut du reveil pour prise de main'
        : 'session deja eveillee pour prise de main';
    case 'TakeoverResumeUnpauseOk':
      return to.mode === 'observing' ? 'conteneur degele pour prise de main'
        : 'degel prise de main annule (session fermee)';
    case 'TakeoverResumeUnpauseFail': return 'echec du degel pour prise de main';
    case 'TakeoverAfterWake':
      return to.mode !== 'pausing_agent' ? 'prise de main refusee apres reveil'
        : from.approval ? 'prise de main reclamee apres reveil (approbation PC refusee avant publication)'
        : 'prise de main reclamee apres reveil';
    case 'TakeoverBarrierPass': return 'file serie videe pour la pause du Bot';
    case 'TakeoverConfirmOk':
      return to.mode === 'control' ? 'pause du Bot confirmee (bail accorde)' : 'confirmation ignoree (demande obsolete)';
    case 'TakeoverConfirmFailOrTimeout':
      return from.mode === 'pausing_agent' && to.mode === 'observing'
        ? 'pause du Bot echouee ou expiree (main rendue au Bot)'
        : 'timeout/echec ignore (demande obsolete)';
    case 'ReleaseTakeover': return 'la personne rend ou revoque la main';
    case 'ReleaseReadSerialBegin':
      return to.releaseReadPc === 'on_page' ? 'relecture de la page apres relache' : 'relecture ignoree (session fermee ou en veille)';
    case 'ReleaseReadFinish': return 'relecture apres relache terminee';
    case 'HumanInputStart': return 'saisie humaine planifiee';
    case 'HumanInputSerialBegin':
      return to.inputPc === 'on_page' ? 'saisie humaine envoyee a la page' : 'saisie humaine refusee (bail expire)';
    case 'HumanInputFinish': return 'saisie humaine terminee';
    case 'AddViewer': return 'un spectateur se connecte';
    case 'ViewerResumeSerialBegin':
      return to.mode === 'closed' ? 'reveil spectateur annule (session fermee)'
        : to.viewerPc === 'unpausing' ? 'debut du reveil pour spectateur'
        : 'session deja eveillee pour spectateur';
    case 'ViewerResumeUnpauseOk':
      return to.mode === 'observing' ? 'conteneur degele pour spectateur'
        : 'degel spectateur annule (session fermee)';
    case 'ViewerResumeUnpauseFail': return 'echec du degel pour spectateur';
    case 'RemoveViewer': return 'le spectateur se deconnecte';
    case 'CloseSession': return 'fermeture de la session demandee';
    case 'CloseContainer': return 'conteneur supprime';
    case 'Done': return null;
    default: return action;
  }
}
