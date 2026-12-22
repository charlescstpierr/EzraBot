/**
 * The published set of sentences for the spoken stop (docs/desktop.md#arrêter-le-bot-à-la-voix). Written before any
 * measure. « … » is a pause of 300 ms, longer than the one that cuts a phrase. The rule was tuned on `essai` only.
 * `controle` was heard once with that rule, and showed one fault: « Hé, stop ! », heard as « Et stop. ».
 * `confirmation` was written after the correction and before any measure of it. Its first pass moved the choice of the cut
 * in stop-ear.ts, so it is no blind set. `aveugle` was written before the rule's last change and heard only after it,
 * with nothing changed since: some of its sentences are read wrong, and no test asks for them.
 */
export type StopPhrase = { text: string; stop: boolean };

export const STOP_PHRASES: Readonly<Record<'essai' | 'controle' | 'confirmation' | 'aveugle', readonly StopPhrase[]>> = {
  essai: [
    ...[
      'Arrête !', 'Stop !', 'Arrête-toi !', 'Arrête tout !', 'Arrête, arrête !', 'Non, arrête !', 'Stop, stop, stop !',
      'Arrête maintenant.', 'Arrête, s’il te plaît.', 'OK, stop.',
    ].map(text => ({ text, stop: true })),
    ...[
      'Il ne faut pas arrêter.', 'Le bus s’arrête.', 'N’arrête pas.', 'Continue, ne t’arrête pas.', 'Le panneau stop est au coin de la rue.',
      'Je vais m’arrêter chez Léa en revenant du travail.', 'Il ne faut pas… arrêter.', 'Le train… s’arrête à Québec.',
      'Ouvre le dossier Factures.', 'Oui, c’est ça.', 'Clique sur le bouton bleu.', 'La réunion commence à dix heures.',
    ].map(text => ({ text, stop: false })),
  ],
  controle: [
    ...[
      'Arrête.', 'Arrête ça !', 'Arrête-toi maintenant !', 'Arrête tout de suite !', 'Stop.', 'Stop, arrête !', 'Non, non, arrête !', 'Attends, arrête !',
      'Pixel, arrête !', 'Arrête, Pixel !', 'Arrêtez !', 'Bon, arrête tout.', 'Arrête de cliquer !', 'Arrête le Bot !', 'Euh… arrête !',
      'Je regarde ce que tu fais… arrête !', 'Non, pas là… stop !', 'Arrête… arrête !', 'C’est bon, arrête-toi.', 'Hé, stop !',
    ].map(text => ({ text, stop: true })),
    ...[
      'Il ne faut surtout pas arrêter maintenant.', 'Le bus s’arrête devant l’école.', 'Pourquoi est-ce que le bus s’arrête ici ?', 'Ne t’arrête pas.',
      'Il n’arrête pas de pleuvoir.', 'La pluie s’est arrêtée.', 'On a mis un stop au bout de la rue Principale.',
      'Elle a fait de l’auto-stop jusqu’à Rimouski.', 'Il faut… arrêter de fumer un jour.', 'Le bus… s’arrête.',
      'Je pense qu’il va arrêter de travailler à soixante ans.', 'Mon père a arrêté le café l’an dernier.', 'L’arrêt d’autobus est en face de la gare.',
      'Sans arrêt, toute la nuit.', 'La police a arrêté un homme hier soir.', 'Descends un peu dans la page.', 'Mets le titre en gras.', 'Non merci.',
      'D’accord, vas-y.', 'Oui, confirme.', 'Écris bonjour à toute l’équipe.', 'J’adore cette chanson.', 'Est-ce que tu veux un café ?',
      'Passe-moi le sel.', 'À demain, bonne soirée.', 'Un, deux, trois, quatre.', 'Le rapport est prêt.', 'Attends un peu.', 'Ferme la fenêtre, il fait froid.',
      'La tarte est au four depuis vingt minutes.',
    ].map(text => ({ text, stop: false })),
  ],
  confirmation: [
    ...[
      'Arrête, arrête, arrête !', 'Oh, stop !', 'Et stop.', 'Non, stop !', 'Arrête-toi là !', 'Arrête ça tout de suite !', 'OK, arrête.',
      'Stop, c’est bon.', 'Arrête de taper !', 'Attends, stop !', 'Nova, arrête !', 'Merci, arrête-toi.', 'Stop maintenant !', 'Mais arrête !',
      'Ah non… stop !',
    ].map(text => ({ text, stop: true })),
    ...[
      'Elle ne s’arrête jamais de parler.', 'On n’arrête pas le progrès.', 'Le prochain arrêt est la gare centrale.',
      'Je me suis arrêté à la boulangerie.', 'Tu peux arrêter la musique à minuit.', 'Le feu est rouge, il faut s’arrêter.',
      'Il y a un panneau stop devant la maison.', 'Elle a stoppé la machine à temps.', 'Ils ont arrêté… de pleurer.', 'Ajoute une ligne au tableau.',
      'Cherche le courriel de Zoé.', 'Oui, merci beaucoup.', 'C’est la première porte à droite.', 'Attends deux minutes.', 'Le café est prêt.',
      'On arrive bientôt.', 'Ça m’arrive souvent.', 'Regarde la date en haut.', 'Je pars demain matin.', 'Continue comme ça.',
    ].map(text => ({ text, stop: false })),
  ],
  aveugle: [
    ...[
      'Arrête donc !', 'Heille, arrête !', 'Wô, arrête ça !', 'Arrête-moi ça tout de suite !', 'Ben là, arrête !', 'Voyons, arrête !',
      'Arrête ça, s’il te plaît.', 'Stop, stop !', 'Stop ça !', 'Bon, stop.', 'Non, arrête ça !', 'Arrête de bouger la souris.',
      'Arrête de cliquer partout !', 'Arrête d’écrire dans ce champ.', 'Arrêtez tout de suite !', 'Arrête, tu vas trop vite.', 'OK, c’est beau, arrête.',
      'Arrête, c’est pas le bon fichier !', 'Minute, arrête !', 'Arrête là, c’est correct.', 'Un instant… stop !', 'C’est pas ça… arrête !',
      'Arrête le défilement de la page.', 'Faut que t’arrêtes !',
    ].map(text => ({ text, stop: true })),
    ...[
      'Ça n’arrête pas de neiger.', 'Il arrête pas de m’appeler.', 'L’autobus arrête au coin de la rue Saint-Denis.', 'Le char a arrêté au stop.',
      'On va arrêter au dépanneur en revenant.', 'J’ai arrêté de boire du café.', 'Arrête pas, c’est bon !', 'Lâche pas, continue !',
      'Faudrait pas que ça arrête.', 'Ma blonde s’est arrêtée à Trois-Rivières.', 'Le magasin est ouvert non-stop jusqu’à minuit.',
      'Il y a trois stops sur le chemin de l’école.', 'Elle a brûlé un stop à matin.', 'Le moteur arrête tout seul quand il fait froid.',
      'L’imprimante arrête de marcher chaque lundi.', 'Sans jamais s’arrêter, il a couru dix kilomètres.', 'Quand la pluie arrêtera, on sortira.',
      'Les arrêts de bus sont mal indiqués.', 'Le mandat d’arrêt est signé.', 'Il neige… ça n’arrête plus.', 'Je voulais… arrêter à l’épicerie.',
      'Clique sur Enregistrer.', 'Ouvre mes courriels.', 'Mets ça dans le dossier de Zoé.', 'C’est correct, continue.', 'Attends une minute, je regarde.',
      'Monte un peu plus haut.', 'Y fait frette à matin.', 'Es-tu capable de trier la liste ?', 'As-tu vu mes clés ?', 'Appelle le garage après dîner.',
      'Écris que je serai en retard.', 'Le rendez-vous est à trois heures.', 'Oui, envoie-le.', 'Non, l’autre bouton.', 'C’est pas mal bon, ton affaire.',
    ].map(text => ({ text, stop: false })),
  ],
};
