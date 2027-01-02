/* Release wording uses Cash Quest's own place names, not the temporary UK comparison deck. */
(function(E){
 const c=E.deckDefinitions.chance,h=E.deckDefinitions.chest;
 c[1].to=24;c[1].text='Travel to '+E.tiles[24].name+'. Collect £200 if you pass GO.';
 c[2].to=39;c[2].text='Advance to '+E.tiles[39].name+'.';
 c[3].text='Visit '+E.tiles[11].name+'. Collect £200 if you pass GO.';
 for(const i of [4,5])c[i].text='Take the next station. Buy it if available, or pay its owner twice the normal rent.';
 c[6].text='Visit the next utility. Buy it if available, or roll two dice and pay the owner ten times the total.';
 c[10].text='Go straight to jail. No GO payment.';
 c[13].text='Take a trip to '+E.tiles[5].name+'. Collect £200 if you pass GO.';
 c[14].text='Share £50 with each other player.';
 h[5].text='Go straight to jail. No GO payment.';
 h[8].text='It is your birthday. Collect £10 from each other player.';
})(window.PropertyQuest);
