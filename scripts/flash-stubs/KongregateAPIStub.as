package
{
   import flash.display.Sprite;
   import flash.events.EventDispatcher;

   // Offline stand-in for Kongregate's API_AS3_Local.swf. It acts like a signed-out guest:
   // stats are dropped, nothing is bought, and nothing is sent anywhere.
   public dynamic class KongregateAPIStub extends Sprite
   {
      public var services:Object;
      public var stats:Object;
      public var mtx:Object;
      public var user:Object;
      public var scores:Object;
      public var sharedContent:Object;
      public var images:Object;
      public var chat:Object;
      public var connected:Boolean = true;

      public function KongregateAPIStub()
      {
         super();
         var ev:EventDispatcher = new EventDispatcher();
         var noop:Function = function(... rest):void
         {
         };
         var fail:Function = function(... rest):void
         {
            var cb:* = rest.length > 0 ? rest[rest.length - 1] : null;
            if(cb is Function)
            {
               cb({"success":false,"data":[]});
            }
         };
         services = {
            "connect":function(... rest):Boolean
            {
               return true;
            },
            "isConnected":function():Boolean
            {
               return true;
            },
            "isGuest":function():Boolean
            {
               return true;
            },
            "getUsername":function():String
            {
               return "Guest";
            },
            "getUserId":function():Number
            {
               return 0;
            },
            "getUserID":function():Number
            {
               return 0;
            },
            "getGameAuthToken":function():String
            {
               return "";
            },
            "showSignInBox":noop,
            "showRegistrationBox":noop,
            "showShoutBox":noop,
            "showFeedPostBox":noop,
            "showInvitationBox":noop,
            "privateMessage":noop,
            "resizeGame":noop,
            "addEventListener":function(type:String, listener:Function, ... rest):void
            {
               ev.addEventListener(type,listener);
            },
            "removeEventListener":function(type:String, listener:Function, ... rest):void
            {
               ev.removeEventListener(type,listener);
            }
         };
         stats = {
            "submit":noop,
            "submitArray":noop
         };
         scores = {
            "submit":noop,
            "setMode":noop
         };
         user = {
            "getName":function():String
            {
               return "Guest";
            },
            "getId":function():Number
            {
               return 0;
            },
            "isGuest":function():Boolean
            {
               return true;
            }
         };
         mtx = {
            "requestUserItemList":fail,
            "requestItemList":fail,
            "purchaseItems":fail,
            "showKredPurchaseDialog":fail,
            "useItemInstance":fail
         };
         sharedContent = {
            "addLoadListener":noop,
            "browse":noop,
            "save":noop
         };
         images = {
            "submit":noop
         };
         chat = {
            "showTab":noop,
            "closeTab":noop,
            "displayMessage":noop,
            "clearMessages":noop,
            "addEventListener":noop
         };
      }
   }
}
